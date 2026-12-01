// Bring-your-own provider keys and the Figma token (D29a): validation before saving, encryption, and the
// per-user PUT limit. The plaintext key exists only in the PUT request's memory: it is sent to its provider
// once to check it, encrypted, and dropped. Nothing here logs it, returns it or puts it in an error.
import { audit, setProviderKey } from '@page-flow/db';
import {
  AI_PROVIDERS,
  encryptProviderKey,
  FIGMA_TOKEN_PROVIDER,
  keyLast4,
  type AiProvider,
  type ProviderKeyInfo,
} from '@page-flow/shared';
import { HttpError } from './api';
import { getDb } from './db';
import { env } from './env';
import { createRateLimiter } from './rate-limit';

/** Every provider a user can save a key for: the AI providers and Figma, which no model can resolve. */
export type KeyProvider = AiProvider | typeof FIGMA_TOKEN_PROVIDER;

export const isAiProvider = (p: string | undefined): p is AiProvider =>
  p !== undefined && Object.hasOwn(AI_PROVIDERS, p);

/**
 * PUT /api/me/provider-keys/:provider and PUT /api/me/figma-token: 5 attempts per minute per user, shared
 * (each one calls the provider).
 */
export const PUT_LIMIT = { limit: 5, windowMs: 60_000 };
const g = globalThis as typeof globalThis & {
  __pfKeyPutLimiter?: ReturnType<typeof createRateLimiter>;
};
// On globalThis so dev HMR does not reset the window.
export const putLimiter = (g.__pfKeyPutLimiter ??= createRateLimiter(PUT_LIMIT));

const CHECK_TIMEOUT_MS = 10_000;

/** One cheap, free call per provider (list models; Figma's own user). Only the status code is read. */
const CHECKS: Record<
  KeyProvider,
  (key: string) => { url: string; headers: Record<string, string>; redirect: RequestRedirect }
> = {
  anthropic: (key) => ({
    url: 'https://api.anthropic.com/v1/models?limit=1',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    redirect: 'error',
  }),
  openai: (key) => ({
    url: 'https://api.openai.com/v1/models',
    headers: { authorization: `Bearer ${key}` },
    redirect: 'error',
  }),
  // D29: the only Figma call web makes; every design fetch runs in the worker. A 3xx is not followed and
  // counts as unavailable.
  [FIGMA_TOKEN_PROVIDER]: (key) => ({
    url: 'https://api.figma.com/v1/me',
    headers: { 'X-Figma-Token': key },
    redirect: 'manual',
  }),
};

export type KeyCheck = 'valid' | 'invalid' | 'unavailable';

/**
 * `invalid` when the provider refuses the key (401/403), `valid` on 2xx, `unavailable` for anything else
 * (rate limit, outage, timeout, network). The response body is never read, so nothing it echoes travels on.
 */
export async function checkProviderKey(provider: KeyProvider, key: string): Promise<KeyCheck> {
  const { url, headers, redirect } = CHECKS[provider](key);
  try {
    const res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      redirect,
    });
    await res.body?.cancel().catch(() => undefined);
    if (res.ok) return 'valid';
    if (res.status === 401 || res.status === 403) return 'invalid';
    console.warn(`provider key check: ${provider} answered ${res.status}`);
    return 'unavailable';
  } catch (err) {
    // The error's name only: a fetch error's cause can hold request details.
    console.warn(
      `provider key check: ${provider} unreachable (${err instanceof Error ? err.name : typeof err})`,
    );
    return 'unavailable';
  }
}

/** Encrypts and saves (insert or replace) the user's key, auditing `provider_key.set`. */
export function saveProviderKey(
  userId: string,
  provider: KeyProvider,
  plaintext: string,
): Promise<ProviderKeyInfo> {
  return setProviderKey(getDb(), {
    userId,
    provider,
    encrypted: encryptProviderKey({
      plaintext,
      userId,
      provider,
      secret: env().PROVIDER_KEY_SECRET,
    }),
    last4: keyLast4(plaintext),
  });
}

/**
 * The PUT handler body shared by provider keys and the Figma token: rate limit, one check with the provider,
 * then save. A refused key is audited as `provider_key.validation_failed` by provider name only.
 */
export async function putProviderKey(
  userId: string,
  provider: KeyProvider,
  apiKey: string,
): Promise<Response> {
  const limited = putLimiter.take(userId);
  if (!limited.ok) {
    return Response.json(
      { error: 'rate_limited' },
      { status: 429, headers: { 'retry-after': String(limited.retryAfterSec) } },
    );
  }
  const check = await checkProviderKey(provider, apiKey);
  if (check === 'invalid') {
    await audit(getDb(), {
      actorId: userId,
      action: 'provider_key.validation_failed',
      data: { provider },
    });
    throw new HttpError(422, 'key_invalid');
  }
  if (check === 'unavailable') throw new HttpError(502, 'key_check_unavailable');
  // Not route()'s generic logging: a failed query's error carries its parameters (the ciphertext).
  const info = await saveProviderKey(userId, provider, apiKey).catch((err: unknown) => {
    console.error(
      `saving a ${provider} key failed (${err instanceof Error ? err.name : typeof err})`,
    );
    throw new HttpError(500, 'internal_error');
  });
  return Response.json(info);
}

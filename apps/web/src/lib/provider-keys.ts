// Bring-your-own provider keys: validation before saving, encryption, and the per-user PUT limit.
// The plaintext key exists only in the PUT request's memory: it is sent to its provider once to check it,
// encrypted, and dropped. Nothing here logs it, returns it or puts it in an error.
import { setProviderKey } from '@page-flow/db';
import {
  AI_PROVIDERS,
  encryptProviderKey,
  keyLast4,
  type AiProvider,
  type ProviderKeyInfo,
} from '@page-flow/shared';
import { getDb } from './db';
import { env } from './env';
import { createRateLimiter } from './rate-limit';

export const isAiProvider = (p: string | undefined): p is AiProvider =>
  p !== undefined && Object.hasOwn(AI_PROVIDERS, p);

/** PUT /api/me/provider-keys/:provider: 5 attempts per minute per user (each one calls the provider). */
export const PUT_LIMIT = { limit: 5, windowMs: 60_000 };
const g = globalThis as typeof globalThis & {
  __pfKeyPutLimiter?: ReturnType<typeof createRateLimiter>;
};
// On globalThis so dev HMR does not reset the window.
export const putLimiter = (g.__pfKeyPutLimiter ??= createRateLimiter(PUT_LIMIT));

const CHECK_TIMEOUT_MS = 10_000;

/** One cheap, free call per provider: list models. Only the status code is read. */
const CHECKS: Record<
  AiProvider,
  (key: string) => { url: string; headers: Record<string, string> }
> = {
  anthropic: (key) => ({
    url: 'https://api.anthropic.com/v1/models?limit=1',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
  }),
  openai: (key) => ({
    url: 'https://api.openai.com/v1/models',
    headers: { authorization: `Bearer ${key}` },
  }),
};

export type KeyCheck = 'valid' | 'invalid' | 'unavailable';

/**
 * `invalid` when the provider refuses the key (401/403), `valid` on 2xx, `unavailable` for anything else
 * (rate limit, outage, timeout, network). The response body is never read, so nothing it echoes travels on.
 */
export async function checkProviderKey(provider: AiProvider, key: string): Promise<KeyCheck> {
  const { url, headers } = CHECKS[provider](key);
  try {
    const res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      redirect: 'error',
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
  provider: AiProvider,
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

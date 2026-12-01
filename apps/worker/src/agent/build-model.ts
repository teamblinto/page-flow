// The SDK model for a registry row and an already-resolved API key. No env and no database here:
// `resolveModel` (models.ts) chooses the key; the provider smoke test passes its own.
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { defaultSettingsMiddleware, wrapLanguageModel, type LanguageModel } from 'ai';
import type { ModelRole } from '@page-flow/shared';

/** Providers buildModel can build, and the worker env variable holding each one's server key. */
export const SERVER_KEY_ENV = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
} as const;
export type KeyedProvider = keyof typeof SERVER_KEY_ENV;

export const isKeyedProvider = (p: string): p is KeyedProvider => Object.hasOwn(SERVER_KEY_ENV, p);

const REDACTED = '[redacted]';

/**
 * fetch for one model's provider client. Error bodies become the SDK error's message and `responseBody`,
 * which reach logs and run events, so a provider echoing the key back is redacted before the SDK reads it.
 * Successful (streamed) responses pass through untouched. Reads globalThis.fetch per call, so tests can stub it.
 */
export function redactingFetch(apiKey: string): typeof fetch {
  return async (input, init) => {
    const res = await globalThis.fetch(input, init);
    if (res.ok) return res;
    const body = await res.text();
    return new Response(body.replaceAll(apiKey, REDACTED), {
      status: res.status,
      statusText: res.statusText.replaceAll(apiKey, REDACTED),
      headers: res.headers,
    });
  };
}

/** Throws for a provider or role buildModel cannot serve, before any key is looked up. */
export function assertBuildable(
  provider: string,
  role: ModelRole,
): asserts provider is KeyedProvider {
  // docs/architecture.md: DeepSeek serves text roles only; it has no image input.
  if (provider === 'deepseek' && role === 'vision') {
    throw new Error('provider deepseek cannot serve the vision role (no image input)');
  }
  if (!isKeyedProvider(provider)) throw new Error(`unknown provider: ${provider}`);
}

/**
 * The SDK model for a registry row. `apiKey` is the key resolveModel chose (the run creator's or the
 * server's); it lives only in this model's closure and never appears in an error.
 * The returned model is the run's model for its whole life: the SDK's own retries (`maxRetries`)
 * repeat the same provider and model, and nothing here falls back to another provider.
 */
export function buildModel(
  record: { provider: string; modelId: string },
  role: ModelRole,
  apiKey: string,
): LanguageModel {
  assertBuildable(record.provider, role);
  if (!apiKey) throw new Error(`no API key given for ${record.provider}`);
  const fetch = redactingFetch(apiKey);
  switch (record.provider) {
    case 'anthropic':
      return createAnthropic({ apiKey, fetch })(record.modelId);
    case 'openai':
      // D25: OpenAI stores Responses API requests by default; client material must not stay there.
      return wrapLanguageModel({
        model: createOpenAI({ apiKey, fetch }).responses(record.modelId),
        middleware: defaultSettingsMiddleware({
          settings: { providerOptions: { openai: { store: false } } },
        }),
      });
  }
}

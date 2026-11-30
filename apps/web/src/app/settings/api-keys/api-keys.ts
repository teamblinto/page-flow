import type { ProviderKeyInfo } from '@page-flow/shared';

/** Display names, in the order the settings page lists providers. */
export const PROVIDER_LABELS = { anthropic: 'Anthropic', openai: 'OpenAI' } as const;
export type Provider = keyof typeof PROVIDER_LABELS;

/** The only form a saved key is ever shown in. */
export const maskedKey = (last4: string) => `••••${last4}`;

const MESSAGES: Record<string, string> = {
  key_invalid: 'The provider rejected this key. Check that you copied all of it.',
  key_check_unavailable:
    'Could not reach the provider to check the key. Nothing was saved; try again in a minute.',
  rate_limited: 'Too many attempts. Wait a minute, then try again.',
  invalid_request: 'That does not look like an API key.',
  not_found: 'No key is saved for this provider.',
  unauthorized: 'Your session has expired. Sign in again.',
};

export function errorMessage(code: string): string {
  return MESSAGES[code] ?? `Something went wrong (${code}).`;
}

/** JSON request to /api/me/provider-keys/:provider; throws an Error whose message is the API error code. */
export async function keyRequest(
  method: 'PUT' | 'DELETE',
  provider: Provider,
  body?: { apiKey: string },
): Promise<ProviderKeyInfo | null> {
  const res = await fetch(`/api/me/provider-keys/${provider}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (res.status === 204) return null;
  const data = (await res.json().catch(() => ({}))) as ProviderKeyInfo & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `http_${res.status}`);
  return data;
}

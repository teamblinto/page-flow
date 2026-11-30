// Bring-your-own provider keys for the signed-in user only. Every response about a key is exactly
// { provider, last4, updatedAt }; the key itself never leaves this request after it is saved.
import { audit, deleteProviderKey, getProviderKeyInfo } from '@page-flow/db';
import { providerApiKeySchema } from '@page-flow/shared';
import { z } from 'zod';
import { HttpError, route } from '@/lib/api';
import { getDb } from '@/lib/db';
import { checkProviderKey, isAiProvider, putLimiter, saveProviderKey } from '@/lib/provider-keys';

const provider = (params: Record<string, string>) => {
  const p = params.provider;
  if (!isAiProvider(p)) throw new HttpError(404, 'not_found');
  return p;
};

export const GET = route({}, async ({ params, user }) => {
  const info = await getProviderKeyInfo(getDb(), user.id, provider(params));
  if (!info) throw new HttpError(404, 'not_found');
  return Response.json(info);
});

export const PUT = route(
  { body: z.object({ apiKey: providerApiKeySchema }).strict() },
  async ({ params, user, body }) => {
    const p = provider(params);
    const limited = putLimiter.take(user.id);
    if (!limited.ok) {
      return Response.json(
        { error: 'rate_limited' },
        { status: 429, headers: { 'retry-after': String(limited.retryAfterSec) } },
      );
    }
    const check = await checkProviderKey(p, body.apiKey);
    if (check === 'invalid') {
      await audit(getDb(), {
        actorId: user.id,
        action: 'provider_key.validation_failed',
        data: { provider: p },
      });
      throw new HttpError(422, 'key_invalid');
    }
    if (check === 'unavailable') throw new HttpError(502, 'key_check_unavailable');
    // Not route()'s generic logging: a failed query's error carries its parameters (the ciphertext).
    const info = await saveProviderKey(user.id, p, body.apiKey).catch((err: unknown) => {
      console.error(`saving a ${p} key failed (${err instanceof Error ? err.name : typeof err})`);
      throw new HttpError(500, 'internal_error');
    });
    return Response.json(info);
  },
);

export const DELETE = route({}, async ({ params, user }) => {
  const p = provider(params);
  if (!(await deleteProviderKey(getDb(), user.id, p))) throw new HttpError(404, 'not_found');
  return new Response(null, { status: 204 });
});

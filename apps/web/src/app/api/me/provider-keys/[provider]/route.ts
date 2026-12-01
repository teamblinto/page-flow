// Bring-your-own provider keys for the signed-in user only. Every response about a key is exactly
// { provider, last4, updatedAt }; the key itself never leaves this request after it is saved.
import { deleteProviderKey, getProviderKeyInfo } from '@page-flow/db';
import { providerApiKeySchema } from '@page-flow/shared';
import { z } from 'zod';
import { HttpError, route } from '@/lib/api';
import { getDb } from '@/lib/db';
import { isAiProvider, putProviderKey } from '@/lib/provider-keys';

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
  async ({ params, user, body }) => putProviderKey(user.id, provider(params), body.apiKey),
);

export const DELETE = route({}, async ({ params, user }) => {
  const p = provider(params);
  if (!(await deleteProviderKey(getDb(), user.id, p))) throw new HttpError(404, 'not_found');
  return new Response(null, { status: 204 });
});

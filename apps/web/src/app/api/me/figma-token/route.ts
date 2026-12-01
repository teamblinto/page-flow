// The signed-in user's Figma personal access token (D29a), stored as a provider key with provider 'figma'.
// Same answers as /api/me/provider-keys/:provider: { provider, last4, updatedAt } and nothing else.
import { deleteProviderKey, getProviderKeyInfo } from '@page-flow/db';
import { FIGMA_TOKEN_PROVIDER, providerApiKeySchema } from '@page-flow/shared';
import { z } from 'zod';
import { HttpError, route } from '@/lib/api';
import { getDb } from '@/lib/db';
import { putProviderKey } from '@/lib/provider-keys';

export const GET = route({}, async ({ user }) => {
  const info = await getProviderKeyInfo(getDb(), user.id, FIGMA_TOKEN_PROVIDER);
  if (!info) throw new HttpError(404, 'not_found');
  return Response.json(info);
});

export const PUT = route(
  { body: z.object({ apiKey: providerApiKeySchema }).strict() },
  async ({ user, body }) => putProviderKey(user.id, FIGMA_TOKEN_PROVIDER, body.apiKey),
);

export const DELETE = route({}, async ({ user }) => {
  if (!(await deleteProviderKey(getDb(), user.id, FIGMA_TOKEN_PROVIDER)))
    throw new HttpError(404, 'not_found');
  return new Response(null, { status: 204 });
});

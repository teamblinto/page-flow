import { route } from '@/lib/api';

export const POST = route({ minRole: 'member' }, async () =>
  Response.json({ error: 'not_implemented' }, { status: 501 }),
);

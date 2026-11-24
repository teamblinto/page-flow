import { briefs } from '@page-flow/db';
import { desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { route } from '@/lib/api';
import { getDb } from '@/lib/db';

export const GET = route({ minRole: 'viewer' }, async ({ params }) => {
  const [brief] = await getDb()
    .select({
      id: briefs.id,
      revision: briefs.revision,
      content: briefs.content,
      createdAt: briefs.createdAt,
    })
    .from(briefs)
    .where(eq(briefs.projectId, params.id!))
    .orderBy(desc(briefs.revision))
    .limit(1);
  return Response.json({ brief: brief ?? null });
});

export const PUT = route(
  { minRole: 'member', body: z.object({ content: z.record(z.string(), z.unknown()) }) },
  async ({ params, user, body }) => {
    const projectId = params.id!;
    const [brief] = await getDb()
      .insert(briefs)
      .values({
        projectId,
        content: body.content,
        createdBy: user.id,
        revision: sql`(select coalesce(max(${briefs.revision}), 0) + 1 from ${briefs} where ${briefs.projectId} = ${projectId})`,
      })
      .returning({ id: briefs.id, revision: briefs.revision });
    return Response.json({ brief });
  },
);

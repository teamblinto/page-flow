import { briefs } from '@page-flow/db';
import { desc, eq } from 'drizzle-orm';
import { route } from '@/lib/api';
import { putBrief } from '@/lib/briefs';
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

export const PUT = putBrief;

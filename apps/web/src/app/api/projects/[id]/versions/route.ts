import { versions } from '@page-flow/db';
import { desc, eq } from 'drizzle-orm';
import { route } from '@/lib/api';
import { getDb } from '@/lib/db';

export const GET = route({ minRole: 'viewer' }, async ({ params }) => {
  const rows = await getDb()
    .select({
      id: versions.id,
      number: versions.number,
      source: versions.source,
      summary: versions.summary,
      authorId: versions.authorId,
      commitSha: versions.commitSha,
      createdAt: versions.createdAt,
    })
    .from(versions)
    .where(eq(versions.projectId, params.id!))
    .orderBy(desc(versions.number))
    .limit(200);
  return Response.json({ versions: rows });
});

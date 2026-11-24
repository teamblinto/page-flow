import { versions } from '@page-flow/db';
import { JOBS } from '@page-flow/shared';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { HttpError, route } from '@/lib/api';
import { getDb } from '@/lib/db';
import { enqueue } from '@/lib/queue';

export const POST = route({ minRole: 'member' }, async ({ params, user }) => {
  const projectId = params.id!;
  const n = z.coerce.number().int().positive().safeParse(params.n);
  if (!n.success) throw new HttpError(404, 'not_found');

  const version = await getDb().transaction(async (tx) => {
    const [target] = await tx
      .select({ manifest: versions.manifest })
      .from(versions)
      .where(and(eq(versions.projectId, projectId), eq(versions.number, n.data)));
    if (!target) throw new HttpError(404, 'not_found');
    const [latest] = await tx
      .select({ id: versions.id, number: versions.number })
      .from(versions)
      .where(eq(versions.projectId, projectId))
      .orderBy(desc(versions.number))
      .limit(1);
    const [row] = await tx
      .insert(versions)
      .values({
        projectId,
        parentId: latest!.id,
        number: latest!.number + 1,
        source: 'restore',
        manifest: target.manifest,
        summary: `Restored version ${n.data}`,
        authorId: user.id,
      })
      .returning({ id: versions.id, number: versions.number });
    return row!;
  });
  await enqueue(JOBS.previewBuild, { projectId, versionId: version.id });
  await enqueue(JOBS.githubSync, { projectId });
  return Response.json({ version }, { status: 201 });
});

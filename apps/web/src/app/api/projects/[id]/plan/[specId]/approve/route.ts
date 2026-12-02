import { pageSpecs } from '@page-flow/db';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { HttpError, route } from '@/lib/api';
import { getDb } from '@/lib/db';
import { enqueueRun, insertRun } from '@/lib/runs';

export const POST = route({ minRole: 'member' }, async ({ params, user }) => {
  const projectId = params.id!;
  const specId = z.uuid().safeParse(params.specId);
  if (!specId.success) throw new HttpError(404, 'not_found');
  const runId = await getDb().transaction(async (tx) => {
    const approved = await tx
      .update(pageSpecs)
      .set({ status: 'approved', approvedBy: user.id, approvedAt: new Date() })
      .where(
        and(
          eq(pageSpecs.id, specId.data),
          eq(pageSpecs.projectId, projectId),
          eq(pageSpecs.status, 'proposed'),
        ),
      )
      .returning({ id: pageSpecs.id });
    if (approved.length === 0) throw new HttpError(404, 'not_found');
    return insertRun(tx, { projectId, userId: user.id, kind: 'generate' });
  });
  await enqueueRun(runId).catch(async (err: unknown) => {
    // The generate run failed unqueued; put the spec back so it can be approved again.
    await getDb()
      .update(pageSpecs)
      .set({ status: 'proposed', approvedBy: null, approvedAt: null })
      .where(eq(pageSpecs.id, specId.data));
    throw err;
  });
  return Response.json({ runId }, { status: 201 });
});

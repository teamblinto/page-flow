import { JOBS } from '@page-flow/shared';
import { z } from 'zod';
import { HttpError, route } from '@/lib/api';
import { getDb } from '@/lib/db';
import { enqueue } from '@/lib/queue';
import { restoreVersion } from '@/lib/restore';

export const POST = route({ minRole: 'member' }, async ({ params, user }) => {
  const projectId = params.id!;
  const n = z.coerce.number().int().positive().safeParse(params.n);
  if (!n.success) throw new HttpError(404, 'not_found');

  const version = await restoreVersion(getDb(), { projectId, number: n.data, userId: user.id });
  // The version is committed; a failed enqueue must not turn into a 500 that invites a duplicate restore.
  const jobs = await Promise.allSettled([
    enqueue(JOBS.workspaceReset, { projectId }),
    enqueue(JOBS.previewBuild, { projectId, versionId: version.id }),
    enqueue(JOBS.githubSync, { projectId }),
  ]);
  for (const job of jobs)
    if (job.status === 'rejected')
      console.error('restore: enqueue failed', {
        projectId,
        versionId: version.id,
        error: job.reason instanceof Error ? job.reason.message : String(job.reason),
      });
  return Response.json({ version }, { status: 201 });
});

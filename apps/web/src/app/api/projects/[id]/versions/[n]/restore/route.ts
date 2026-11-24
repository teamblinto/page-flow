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
  await enqueue(JOBS.workspaceReset, { projectId });
  await enqueue(JOBS.previewBuild, { projectId, versionId: version.id });
  await enqueue(JOBS.githubSync, { projectId });
  return Response.json({ version }, { status: 201 });
});

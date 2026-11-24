import { JOBS, RUN_KINDS } from '@page-flow/shared';
import { z } from 'zod';
import { route } from '@/lib/api';
import { getDb } from '@/lib/db';
import { enqueue } from '@/lib/queue';
import { insertRun } from '@/lib/runs';

const runBody = z.object({
  kind: z.enum(RUN_KINDS),
  message: z.string().trim().min(1).max(10_000).optional(),
});

export const POST = route({ minRole: 'member', body: runBody }, async ({ params, user, body }) => {
  const runId = await getDb().transaction((tx) =>
    insertRun(tx, {
      projectId: params.id!,
      userId: user.id,
      kind: body.kind,
      message: body.message,
    }),
  );
  await enqueue(JOBS.run, { runId });
  return Response.json({ runId }, { status: 201 });
});

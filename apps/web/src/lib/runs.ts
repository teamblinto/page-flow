import { assets, messages, runs, type Db } from '@page-flow/db';
import { intakeRunInputSchema, JOBS, type RunKind } from '@page-flow/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { HttpError, isUniqueViolation } from './api';
import { getDb } from './db';
import { enqueue } from './queue';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Inserts a queued run (and its chat message) in the caller's transaction; 409 `run_active` if one is queued or running. */
export async function insertRun(
  tx: Tx,
  {
    projectId,
    userId,
    kind,
    message,
    input,
  }: { projectId: string; userId: string; kind: RunKind; message?: string; input?: unknown },
): Promise<string> {
  const [run] = await tx
    .insert(runs)
    .values({ projectId, kind, createdBy: userId, input })
    .returning({ id: runs.id })
    .catch((err: unknown) => {
      throw isUniqueViolation(err) ? new HttpError(409, 'run_active') : err;
    });
  if (message)
    await tx
      .insert(messages)
      .values({ projectId, runId: run!.id, role: 'user', content: message, authorId: userId });
  return run!.id;
}

export const runBody = z.discriminatedUnion('kind', [
  // Intake fields are re-checked with intakeRunInputSchema (its refine cannot be extended).
  z.strictObject({ kind: z.literal('intake'), ...intakeRunInputSchema.shape }),
  z.object({
    kind: z.enum(['plan', 'generate', 'edit']),
    message: z.string().trim().min(1).max(10_000).optional(),
  }),
]);

/** Handler of `POST /api/projects/:id/runs`; route.ts wraps it in `route()`. */
export async function startRun({
  params,
  user,
  body,
}: {
  params: Record<string, string>;
  user: { id: string };
  body: z.infer<typeof runBody>;
}): Promise<Response> {
  const projectId = params.id!;
  const db = getDb();
  let input: unknown;
  if (body.kind === 'intake') {
    const { kind: _, ...fields } = body;
    const intake = intakeRunInputSchema.parse(fields);
    const ids = [...new Set(intake.assetIds ?? [])];
    if (ids.length) {
      const ready = await db
        .select({ id: assets.id })
        .from(assets)
        .where(
          and(eq(assets.projectId, projectId), eq(assets.status, 'ready'), inArray(assets.id, ids)),
        );
      // One code for foreign and not-ready assets, so another project's ids are not confirmed.
      if (ready.length !== ids.length) throw new HttpError(400, 'invalid_assets');
    }
    input = intake;
  }
  const runId = await db.transaction((tx) =>
    insertRun(tx, {
      projectId,
      userId: user.id,
      kind: body.kind,
      message: 'message' in body ? body.message : undefined,
      input,
    }),
  );
  await enqueue(JOBS.run, { runId });
  return Response.json({ runId }, { status: 201 });
}

import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  aiModels,
  appendRunEvent,
  assets,
  getProviderKeyInfo,
  messages,
  runs,
  type Db,
} from '@page-flow/db';
import {
  FIGMA_TOKEN_PROVIDER,
  figmaImportRunInputSchema,
  intakeRunInputSchema,
  JOBS,
  parseFigmaUrl,
  type RunKind,
} from '@page-flow/shared';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { HttpError, isUniqueViolation } from './api';
import { getDb } from './db';
import { env } from './env';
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
    selectedElement,
    input,
    aiModelId,
    retryOfRunId,
  }: {
    projectId: string;
    userId: string;
    kind: RunKind;
    message?: string;
    selectedElement?: unknown;
    input?: unknown;
    aiModelId?: string;
    retryOfRunId?: string;
  },
): Promise<string> {
  const [run] = await tx
    .insert(runs)
    .values({ projectId, kind, createdBy: userId, input, aiModelId, retryOfRunId })
    .returning({ id: runs.id })
    .catch((err: unknown) => {
      throw isUniqueViolation(err) ? new HttpError(409, 'run_active') : err;
    });
  if (message)
    await tx.insert(messages).values({
      projectId,
      runId: run!.id,
      role: 'user',
      content: message,
      selectedElement,
      authorId: userId,
    });
  return run!.id;
}

/**
 * Enqueues the job of a run just committed as `queued`. If that fails the run is failed (as the worker
 * fails one), so it does not hold runs_one_active_per_project_uq forever, and the error is rethrown.
 */
export async function enqueueRun(runId: string): Promise<void> {
  try {
    await enqueue(JOBS.run, { runId });
  } catch (err) {
    const db = getDb();
    const message = 'the run could not be queued';
    const failed = await db
      .update(runs)
      .set({ status: 'failed', error: message, finishedAt: new Date() })
      .where(and(eq(runs.id, runId), eq(runs.status, 'queued')))
      .returning({ id: runs.id });
    if (failed.length) {
      await appendRunEvent(db, runId, { type: 'error', message });
      await appendRunEvent(db, runId, { type: 'status', status: 'failed' });
      await appendRunEvent(db, runId, { type: 'done' });
    }
    throw err;
  }
}

export const runBody = z.discriminatedUnion('kind', [
  // Intake fields are re-checked with intakeRunInputSchema (its refine cannot be extended).
  z.strictObject({ kind: z.literal('intake'), ...intakeRunInputSchema.shape }),
  // D29: `url` is checked in startRun so a bad one answers invalid_figma_url, not invalid_request.
  z.strictObject({
    kind: z.literal('figma_import'),
    url: z.string(),
    tokens: figmaImportRunInputSchema.shape.tokens,
  }),
  z.object({
    kind: z.enum(['plan', 'generate']),
    message: z.string().trim().min(1).max(10_000).optional(),
  }),
  // A retry (D23) sends retryOfRunId and aiModelId together and no message: the failed run's is reused.
  z
    .object({
      kind: z.literal('edit'),
      message: z.string().trim().min(1).max(10_000).optional(),
      retryOfRunId: z.uuid().optional(),
      aiModelId: z.uuid().optional(),
    })
    .refine(
      (b) =>
        (b.retryOfRunId === undefined) === (b.aiModelId === undefined) &&
        !(b.retryOfRunId && b.message !== undefined),
      { message: 'a retry sends retryOfRunId and aiModelId together, without message' },
    ),
]);

/** Checks a retry of `retryOfRunId` on `aiModelId` (D23) and returns the failed run's user message to reuse. */
async function checkRetry(
  db: Db,
  projectId: string,
  { retryOfRunId, aiModelId }: { retryOfRunId: string; aiModelId: string },
) {
  const [failed] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.id, retryOfRunId), eq(runs.projectId, projectId)));
  if (!failed) throw new HttpError(404, 'run_not_found');
  if (failed.kind !== 'edit') throw new HttpError(409, 'retry_not_edit');
  if (failed.status !== 'failed') throw new HttpError(409, 'retry_not_failed');
  const [latest] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(eq(runs.projectId, projectId))
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(1);
  if (latest?.id !== failed.id) throw new HttpError(409, 'retry_not_latest');

  const [model] = await db.select().from(aiModels).where(eq(aiModels.id, aiModelId));
  if (!model?.enabled) throw new HttpError(422, 'model_unavailable');
  // A run from before ai_model_id was recorded is compared by runs.model, which the worker writes as provider/modelId.
  const same = failed.aiModelId
    ? failed.aiModelId === aiModelId
    : failed.model === `${model.provider}/${model.modelId}`;
  if (same) throw new HttpError(422, 'model_same');

  const [message] = await db
    .select({ content: messages.content, selectedElement: messages.selectedElement })
    .from(messages)
    .where(and(eq(messages.runId, failed.id), eq(messages.role, 'user')))
    .orderBy(asc(messages.createdAt))
    .limit(1);
  if (!message) throw new HttpError(409, 'retry_no_message');
  return message;
}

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
          and(
            eq(assets.projectId, projectId),
            eq(assets.status, 'ready'),
            // Figma assets (D29e) have no raw file to parse.
            eq(assets.source, 'upload'),
            inArray(assets.id, ids),
          ),
        );
      // One code for foreign and not-ready assets, so another project's ids are not confirmed.
      if (ready.length !== ids.length) throw new HttpError(400, 'invalid_assets');
    }
    input = intake;
  }
  if (body.kind === 'figma_import') {
    // Refused before anything is stored or queued: no user-supplied host is ever fetched (D29b).
    if (parseFigmaUrl(body.url) === null) throw new HttpError(400, 'invalid_figma_url');
    const { kind: _, ...fields } = body;
    input = figmaImportRunInputSchema.parse(fields);
    // The worker uses the run creator's own token, so a run without one could only fail.
    if (!(await getProviderKeyInfo(db, user.id, FIGMA_TOKEN_PROVIDER)))
      throw new HttpError(409, 'figma_not_connected');
    // The worker's ASSETS_DIR is read-only (D5), so web creates the folder the intake container writes the
    // processed Figma images into, as the upload route does.
    await mkdir(path.join(/*turbopackIgnore: true*/ env().ASSETS_DIR, 'processed', projectId), {
      recursive: true,
    });
  }
  const retry =
    body.kind === 'edit' && body.retryOfRunId && body.aiModelId
      ? { retryOfRunId: body.retryOfRunId, aiModelId: body.aiModelId }
      : undefined;
  const reused = retry ? await checkRetry(db, projectId, retry) : undefined;
  const runId = await db.transaction((tx) =>
    insertRun(tx, {
      projectId,
      userId: user.id,
      kind: body.kind,
      message: reused ? reused.content : 'message' in body ? body.message : undefined,
      selectedElement: reused?.selectedElement ?? undefined,
      input,
      ...retry,
    }),
  );
  await enqueueRun(runId);
  return Response.json({ runId }, { status: 201 });
}

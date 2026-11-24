import { messages, runs, type Db } from '@page-flow/db';
import type { RunKind } from '@page-flow/shared';
import { HttpError, isUniqueViolation } from './api';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Inserts a queued run (and its chat message) in the caller's transaction; 409 `run_active` if one is queued or running. */
export async function insertRun(
  tx: Tx,
  {
    projectId,
    userId,
    kind,
    message,
  }: { projectId: string; userId: string; kind: RunKind; message?: string },
): Promise<string> {
  const [run] = await tx
    .insert(runs)
    .values({ projectId, kind, createdBy: userId })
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

import {
  RUN_EVENTS_CHANNEL,
  runEventSchema,
  type RunEvent,
  type RunEventNotify,
} from '@page-flow/shared';
import { eq, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { auditLog, runEvents, runs } from './schema.js';

/** Appends an event with the next per-run seq and notifies listeners. `payload` holds the whole event. */
export async function appendRunEvent(db: Db, runId: string, event: RunEvent): Promise<number> {
  const parsed = runEventSchema.parse(event);
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, runId))
      .for('update');
    if (!run) throw new Error(`Run ${runId} not found`);
    const [next] = await tx
      .select({ seq: sql<number>`coalesce(max(${runEvents.seq}), 0)::int + 1` })
      .from(runEvents)
      .where(eq(runEvents.runId, runId));
    const seq = next!.seq;
    await tx.insert(runEvents).values({ runId, seq, type: parsed.type, payload: parsed });
    await tx.execute(
      sql`select pg_notify(${RUN_EVENTS_CHANNEL}, ${JSON.stringify({ runId, seq } satisfies RunEventNotify)})`,
    );
    return seq;
  });
}

export async function audit(
  db: Db,
  {
    actorId,
    action,
    projectId,
    data,
  }: { actorId: string | null; action: string; projectId?: string; data?: unknown },
): Promise<void> {
  await db.insert(auditLog).values({ actorId, action, projectId, data });
}

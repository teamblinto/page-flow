import { eq, sql } from 'drizzle-orm';
import type { DevSlotStatus } from '@page-flow/shared';
import type { Db } from './client.js';
import { projectState } from './schema.js';

/** Web: marks a dev session as asked for (D26). Returns the time it stored, to tell this answer from an older one. */
export async function requestDevSlot(db: Db, projectId: string): Promise<Date> {
  const [row] = await db
    .update(projectState)
    .set({ devSlot: 'pending', devSlotAt: sql`clock_timestamp()` })
    .where(eq(projectState.projectId, projectId))
    .returning({ at: projectState.devSlotAt });
  if (!row?.at) throw new Error(`project ${projectId} has no project_state row`);
  return row.at;
}

/** Worker (`sandbox-start`): records whether the session got a dev container or falls back to the built preview. */
export async function setDevSlot(
  db: Db,
  projectId: string,
  status: Exclude<DevSlotStatus, 'pending'>,
): Promise<void> {
  await db
    .update(projectState)
    .set({ devSlot: status, devSlotAt: sql`clock_timestamp()` })
    .where(eq(projectState.projectId, projectId));
}

export async function readDevSlot(
  db: Db,
  projectId: string,
): Promise<{ status: DevSlotStatus | null; at: Date | null }> {
  const [row] = await db
    .select({ status: projectState.devSlot, at: projectState.devSlotAt })
    .from(projectState)
    .where(eq(projectState.projectId, projectId));
  return { status: row?.status ?? null, at: row?.at ?? null };
}

import { sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { briefs } from './schema.js';

/**
 * Appends a brief revision: `revision` when given, else the next free number. A writer that took
 * the same number first makes the insert throw a unique violation (23505) on
 * `briefs_project_id_revision_uq`.
 */
export async function appendBriefRevision(
  db: Db,
  input: { projectId: string; content: unknown; createdBy: string | null; revision?: number },
): Promise<{ id: string; revision: number }> {
  const [brief] = await db
    .insert(briefs)
    .values({
      projectId: input.projectId,
      content: input.content,
      createdBy: input.createdBy,
      revision:
        input.revision ??
        sql`(select coalesce(max(${briefs.revision}), 0) + 1 from ${briefs} where ${briefs.projectId} = ${input.projectId})`,
    })
    .returning({ id: briefs.id, revision: briefs.revision });
  return brief!;
}

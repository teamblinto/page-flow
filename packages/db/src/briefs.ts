import { sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { briefs } from './schema.js';

/**
 * Appends the next brief revision for the project. A concurrent writer that takes the same number
 * hits `briefs_project_id_revision_uq` and the insert throws a unique violation (23505).
 */
export async function appendBriefRevision(
  db: Db,
  input: { projectId: string; content: unknown; createdBy: string | null },
): Promise<{ id: string; revision: number }> {
  const [brief] = await db
    .insert(briefs)
    .values({
      projectId: input.projectId,
      content: input.content,
      createdBy: input.createdBy,
      revision: sql`(select coalesce(max(${briefs.revision}), 0) + 1 from ${briefs} where ${briefs.projectId} = ${input.projectId})`,
    })
    .returning({ id: briefs.id, revision: briefs.revision });
  return brief!;
}

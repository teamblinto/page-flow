import { pageSpecSchema, type PageSpec } from '@page-flow/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from './client.js';
import { briefs, pageSpecs } from './schema.js';

/**
 * Inserts a `page_specs` row with status `proposed`. Re-parses `spec`, which comes from a model.
 * Throws if `briefId` is not a brief of `projectId` (the FK alone accepts any project's brief).
 */
export async function insertPageSpec(
  db: Db,
  input: { projectId: string; briefId: string | null; spec: PageSpec },
): Promise<{ id: string }> {
  const plan = pageSpecSchema.parse(input.spec);
  const { projectId, briefId } = input;
  return db.transaction(async (tx) => {
    if (briefId) {
      // FOR SHARE keeps the brief from being deleted between this check and the insert.
      const [brief] = await tx
        .select({ id: briefs.id })
        .from(briefs)
        .where(and(eq(briefs.id, briefId), eq(briefs.projectId, projectId)))
        .for('share');
      if (!brief) throw new Error(`Brief ${briefId} is not in project ${projectId}`);
    }
    const [row] = await tx
      .insert(pageSpecs)
      .values({ projectId, briefId, plan, status: 'proposed' })
      .returning({ id: pageSpecs.id });
    return row!;
  });
}

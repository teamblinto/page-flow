import { pageSpecSchema, type PageSpec } from '@page-flow/shared';
import type { Db } from './client.js';
import { pageSpecs } from './schema.js';

/** Inserts a `page_specs` row with status `proposed`. Re-parses `spec`, which comes from a model. */
export async function insertPageSpec(
  db: Db,
  input: { projectId: string; briefId: string | null; spec: PageSpec },
): Promise<{ id: string }> {
  const plan = pageSpecSchema.parse(input.spec);
  const [row] = await db
    .insert(pageSpecs)
    .values({ projectId: input.projectId, briefId: input.briefId, plan, status: 'proposed' })
    .returning({ id: pageSpecs.id });
  return row!;
}

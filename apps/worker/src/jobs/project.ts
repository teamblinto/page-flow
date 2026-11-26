import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { projects } from '@page-flow/db';
import type { Ctx } from './run.js';

const projectIdSchema = z.uuid();

/**
 * The project a job payload names, or null when the id is malformed or the project is gone; the
 * caller then returns, so pg-boss does not retry a job that can never succeed.
 */
export async function loadProject(
  ctx: Ctx,
  job: string,
  projectId: unknown,
): Promise<typeof projects.$inferSelect | null> {
  const id = projectIdSchema.safeParse(projectId);
  if (!id.success) {
    ctx.log.warn({ job }, `${job}: invalid projectId`);
    return null;
  }
  const [project] = await ctx.db.select().from(projects).where(eq(projects.id, id.data));
  if (!project) ctx.log.warn({ job, projectId: id.data }, `${job}: project not found`);
  return project ?? null;
}

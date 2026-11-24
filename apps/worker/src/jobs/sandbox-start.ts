import { eq } from 'drizzle-orm';
import { projects } from '@page-flow/db';
import type { JobPayloads } from '@page-flow/shared';
import { startDevContainer } from '../sandbox/docker.js';
import type { Ctx } from './run.js';

export async function handleSandboxStart(
  ctx: Ctx,
  { projectId }: JobPayloads['sandbox-start'],
): Promise<void> {
  const [project] = await ctx.db
    .select({ id: projects.id, slug: projects.slug, kitVersion: projects.kitVersion })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!project) throw new Error(`project ${projectId} not found`);
  const { name } = await startDevContainer(project);
  ctx.log.info({ projectId, container: name }, 'dev container ready');
}

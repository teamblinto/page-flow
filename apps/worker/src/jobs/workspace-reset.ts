import { eq } from 'drizzle-orm';
import { acquireProjectLease, projects, releaseProjectLease } from '@page-flow/db';
import { workspaceResetPayloadSchema } from '@page-flow/shared';
import { resetWorkspace } from '../workspace/materialize.js';
import type { Ctx } from './run.js';

const RESET_LEASE_MS = 5 * 60_000;

/** Resets the workspace under the project lease; false if another writer holds it. */
export async function resetUnderLease(
  ctx: Ctx,
  { projectId, slug, writer }: { projectId: string; slug: string; writer: string },
): Promise<boolean> {
  if (!(await acquireProjectLease(ctx.db, { projectId, writer, ttlMs: RESET_LEASE_MS }))) {
    return false;
  }
  try {
    await resetWorkspace(ctx, { projectId, slug });
  } finally {
    await releaseProjectLease(ctx.db, { projectId, writer });
  }
  return true;
}

export async function handleWorkspaceReset(ctx: Ctx, data: unknown, jobId: string): Promise<void> {
  const { projectId } = workspaceResetPayloadSchema.parse(data);
  const [project] = await ctx.db
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!project) {
    ctx.log.warn({ projectId }, 'workspace-reset: project not found');
    return;
  }
  if (!(await resetUnderLease(ctx, { projectId, slug: project.slug, writer: `reset:${jobId}` }))) {
    throw new Error(`project ${projectId} is busy; workspace-reset will retry`);
  }
  ctx.log.info({ projectId }, 'workspace reset');
}

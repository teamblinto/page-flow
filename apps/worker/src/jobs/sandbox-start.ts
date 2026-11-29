import { setDevSlot } from '@page-flow/db';
import type { JobPayloads } from '@page-flow/shared';
import { startDevContainer } from '../sandbox/docker.js';
import { loadProject } from './project.js';
import type { Ctx } from './run.js';

/** Starts (or reuses) the project's dev container and records the answer the session route waits for (D26). */
export async function handleSandboxStart(
  ctx: Ctx,
  { projectId }: JobPayloads['sandbox-start'],
): Promise<void> {
  const project = await loadProject(ctx, 'sandbox-start', projectId);
  if (!project) return;
  // A failed start answers `built` at once, so the builder does not wait out the session route's timeout.
  const { name, mode } = await startDevContainer(project).catch(async (err: unknown) => {
    await setDevSlot(ctx.db, projectId, 'built');
    throw err;
  });
  await setDevSlot(ctx.db, projectId, mode);
  if (mode === 'dev') ctx.log.info({ projectId, container: name }, 'dev container ready');
  else ctx.log.info({ projectId }, 'dev slots full; session falls back to the built preview');
}

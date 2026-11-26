import type { JobPayloads } from '@page-flow/shared';
import { startDevContainer } from '../sandbox/docker.js';
import { loadProject } from './project.js';
import type { Ctx } from './run.js';

export async function handleSandboxStart(
  ctx: Ctx,
  { projectId }: JobPayloads['sandbox-start'],
): Promise<void> {
  const project = await loadProject(ctx, 'sandbox-start', projectId);
  if (!project) return;
  const { name } = await startDevContainer(project);
  ctx.log.info({ projectId, container: name }, 'dev container ready');
}

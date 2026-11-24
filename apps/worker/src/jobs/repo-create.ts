import type { JobPayloads } from '@page-flow/shared';
import { env } from '../env.js';
import type { Ctx } from './run.js';

export async function handleRepoCreate(
  ctx: Ctx,
  { projectId }: JobPayloads['repo-create'],
): Promise<void> {
  if (!env.GITHUB_APP_ID) {
    ctx.log.info({ projectId }, 'repo-create skipped: GITHUB_APP_ID not set');
    return;
  }
  throw new Error('repo-create is not implemented yet');
}

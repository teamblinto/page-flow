import type { JobPayloads } from '@page-flow/shared';
import { env } from '../env.js';
import type { Ctx } from './run.js';

export async function handleGithubSync(
  ctx: Ctx,
  { projectId }: JobPayloads['github-sync'],
): Promise<void> {
  if (!env.GITHUB_APP_ID) {
    ctx.log.info({ projectId }, 'github-sync skipped: GITHUB_APP_ID not set');
    return;
  }
  throw new Error('github-sync is not implemented yet');
}

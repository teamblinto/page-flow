import { PgBoss, type Queue } from 'pg-boss';
import { pino } from 'pino';
import { createDb } from '@page-flow/db';
import { JOBS, type JobName, type JobPayloads } from '@page-flow/shared';
import { env } from './env.js';
import { handleAlerts } from './jobs/alerts.js';
import { handleAssetProcess } from './jobs/asset-process.js';
import { drain, inflightTracker } from './jobs/drain.js';
import { handleGithubSync } from './jobs/github-sync.js';
import { handlePreviewBuild } from './jobs/preview-build.js';
import { handlePrune } from './jobs/prune.js';
import { handleRepoCreate } from './jobs/repo-create.js';
import { failOrphanedRuns, handleRun, RUN_LEASE_MS, type Ctx } from './jobs/run.js';
import { handleSandboxStart } from './jobs/sandbox-start.js';
import { handleWorkspaceReset } from './jobs/workspace-reset.js';
import { reapIdle, syncDevContainers } from './sandbox/docker.js';

const log = pino({ name: 'worker' });
const { db, pool } = createDb(env.DATABASE_URL);
const boss = new PgBoss(env.DATABASE_URL);
boss.on('error', (err) => log.error({ err }, 'pg-boss error'));
const ctx: Ctx = { db, boss, log };
const inflight = inflightTracker();

const retried = { retryLimit: 3, retryDelay: 10, retryBackoff: true };
const queues: Record<JobName, Omit<Queue, 'name'>> = {
  [JOBS.run]: { retryLimit: 0, expireInSeconds: 15 * 60 },
  [JOBS.sandboxStart]: { retryLimit: 1, expireInSeconds: 120 },
  [JOBS.previewBuild]: { ...retried, expireInSeconds: 20 * 60 },
  [JOBS.githubSync]: { ...retried, retryLimit: 10 },
  [JOBS.repoCreate]: { ...retried, retryLimit: 10 },
  [JOBS.alerts]: { retryLimit: 0, expireInSeconds: 120 },
  // A busy reset retries once a minute until a run's lease has had time to expire.
  [JOBS.workspaceReset]: {
    retryLimit: Math.ceil(RUN_LEASE_MS / 60_000) + 1,
    retryDelay: 60,
    retryBackoff: false,
    expireInSeconds: 5 * 60,
  },
  [JOBS.assetProcess]: { ...retried, expireInSeconds: 5 * 60 },
  [JOBS.prune]: { retryLimit: 0, expireInSeconds: 10 * 60 },
};

function work<N extends JobName>(
  name: N,
  handler: (data: JobPayloads[N], signal: AbortSignal, jobId: string) => Promise<void>,
) {
  return boss.work<JobPayloads[N]>(name, async ([job]) => {
    if (job) await inflight.track(handler(job.data, job.signal, job.id));
  });
}

await boss.start();
for (const [name, options] of Object.entries(queues)) await boss.createQueue(name, options);
await failOrphanedRuns(ctx);
await syncDevContainers();

await work(JOBS.run, (data, signal) => handleRun(ctx, data, signal));
await work(JOBS.sandboxStart, (data) => handleSandboxStart(ctx, data));
await work(JOBS.previewBuild, (data, _signal, jobId) => handlePreviewBuild(ctx, data, jobId));
await work(JOBS.githubSync, (data) => handleGithubSync(ctx, data));
await work(JOBS.repoCreate, (data) => handleRepoCreate(ctx, data));
await work(JOBS.alerts, () => handleAlerts(ctx));
await work(JOBS.workspaceReset, (data, _signal, jobId) => handleWorkspaceReset(ctx, data, jobId));
await work(JOBS.assetProcess, (data) => handleAssetProcess(ctx, data));
await work(JOBS.prune, () => handlePrune(ctx));
await boss.schedule(JOBS.alerts, '*/5 * * * *');
await boss.schedule(JOBS.prune, '30 3 * * *');

const reaper = setInterval(() => {
  reapIdle()
    .then((stopped) => stopped.length && log.info({ stopped }, 'stopped idle dev containers'))
    .catch((err: unknown) => log.error({ err }, 'idle reaper failed'));
}, 60_000);

log.info('worker started');

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'draining');
  clearInterval(reaper);
  try {
    await drain(boss, inflight.active);
    await pool.end();
    process.exit(0);
  } catch (err) {
    log.error({ err }, 'shutdown failed');
    process.exit(1);
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

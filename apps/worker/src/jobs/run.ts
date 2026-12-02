import path from 'node:path';
import { and, eq, lt } from 'drizzle-orm';
import type { PgBoss } from 'pg-boss';
import type { Logger } from 'pino';
import { z } from 'zod';
import {
  acquireProjectLease,
  appendRunEvent,
  getProjectRole,
  createVersion,
  messages,
  projects,
  releaseProjectLease,
  runs,
  userSpendTodayUsd,
  VersionAssetError,
  type Db,
} from '@page-flow/db';
import { JOBS, type JobPayloads, type RunEvent, type RunStatus } from '@page-flow/shared';
import { runIntake } from '../agent/intake.js';
import { refreshChatSummary } from '../agent/chat-summary.js';
import { startFigmaCustomRun } from '../agent/figma-custom.js';
import { runFigmaImport } from '../agent/figma-import.js';
import { DAILY_BUDGET_USD, RUN_TIME_LIMIT_MS, runEditAgent } from '../agent/loop.js';
import { runPlan } from '../agent/plan.js';
import { env } from '../env.js';
import { resetWorkspace } from '../workspace/materialize.js';
import { runGenerate } from './generate.js';
import { resetUnderLease } from './workspace-reset.js';

export type Ctx = { db: Db; boss: PgBoss; log: Logger };

const VERSION_WRITE_MARGIN_MS = 5 * 60_000;
export const RUN_LEASE_MS = RUN_TIME_LIMIT_MS + VERSION_WRITE_MARGIN_MS;

const runPayloadSchema = z.object({ runId: z.uuid() });

// D24: fixed text, so no hash or file content reaches the run's error or events.
export const UNKNOWN_ASSET_MESSAGE =
  'The page references an image that is not a ready upload of this project. Use a path from list_assets.';

const assetError = (err: unknown): never => {
  throw err instanceof VersionAssetError ? new Error(UNKNOWN_ASSET_MESSAGE) : err;
};

// Fixed text: an error before the run starts is usually the database's, and its message must not reach the events.
export const START_FAILED_MESSAGE = 'The run could not start. Try again.';

export async function handleRun(
  ctx: Ctx,
  data: JobPayloads['run'],
  jobSignal: AbortSignal,
): Promise<void> {
  const { db, log } = ctx;
  const { runId } = runPayloadSchema.parse(data);
  const emit = (e: RunEvent) => appendRunEvent(db, runId, e);
  const finish: Finish = async (status, error) => {
    await db
      .update(runs)
      .set({ status, error: error ?? null, finishedAt: new Date() })
      .where(eq(runs.id, runId));
    if (error) await emit({ type: 'error', message: error });
    await emit({ type: 'status', status });
    await emit({ type: 'done' });
  };

  // The run queue never retries, so an error here would leave the run queued for good, and
  // runs_one_active_per_project_uq would then refuse every new run of the project.
  let started: Awaited<ReturnType<typeof startRun>>;
  try {
    started = await startRun(ctx, runId, finish);
  } catch (err) {
    log.error({ err, runId }, 'run failed before it started');
    await finish('failed', START_FAILED_MESSAGE).catch((e: unknown) =>
      log.error({ err: e, runId }, 'could not record run failure'),
    );
    return;
  }
  if (!started) return;
  const { run, project, writer } = started;

  let refreshSummary = false;
  let generatedSpecId: string | undefined;
  let committed = false;
  // The version is committed: what follows only propagates it, so a failure is logged and never fails the run.
  const afterVersion = async (version: { id: string; number: number }) => {
    const bestEffort = (what: string, step: () => Promise<unknown>) =>
      // then(step): a step that throws synchronously is caught too.
      Promise.resolve()
        .then(step)
        .catch((e: unknown) => log.error({ err: e, runId, projectId: project.id }, what));
    // D24: a version's images reach the workspace (and so the dev preview) only by materialising it.
    await bestEffort('could not queue workspace reset', () =>
      resetWorkspace(ctx, { projectId: project.id, slug: project.slug }).catch(
        async (e: unknown) => {
          log.error(
            { err: e, runId, projectId: project.id },
            'workspace reset after new version failed',
          );
          await ctx.boss.send(JOBS.workspaceReset, { projectId: project.id });
        },
      ),
    );
    await bestEffort('could not emit version_created', () =>
      emit({ type: 'version_created', versionId: version.id, number: version.number }),
    );
    await bestEffort('could not queue preview build', () =>
      ctx.boss.send(JOBS.previewBuild, { projectId: project.id, versionId: version.id }),
    );
    await bestEffort('could not queue github sync', () =>
      ctx.boss.send(JOBS.githubSync, { projectId: project.id }, { singletonKey: project.id }),
    );
  };

  try {
    await db
      .update(runs)
      .set({ status: 'running', startedAt: new Date() })
      .where(eq(runs.id, runId));
    await emit({ type: 'status', status: 'running' });

    if (run.kind === 'intake') {
      await runIntake({ ctx, run, emit, signal: jobSignal });
      await finish('succeeded');
      return;
    }
    if (run.kind === 'plan') {
      await runPlan({ ctx, run, emit, signal: jobSignal });
      await finish('succeeded');
      return;
    }
    if (run.kind === 'figma_import') {
      // The run id names the fetch's image folder: a run is processed once (status check above).
      await runFigmaImport({ ctx, run, emit, signal: jobSignal, jobId: runId });
      await finish('succeeded');
      return;
    }
    if (run.kind === 'generate') {
      const version = await runGenerate({
        ctx,
        run,
        kitVersion: project.kitVersion,
        templateDir: env.PROJECT_TEMPLATE_DIR,
      }).catch(assetError);
      committed = true;
      await afterVersion(version);
      await finish('succeeded');
      // Only here: if anything above throws, the run is marked failed and must start no D29g follow-up.
      generatedSpecId = version.specId;
      return;
    }
    if (run.kind !== 'edit') {
      await finish('failed', `"${run.kind}" runs are not implemented in the scaffold yet`);
      return;
    }

    const root = path.join(env.WORKSPACES_DIR, project.slug);
    // Every edit starts from the base version (D23). A failed run's restore may have failed and only been queued
    // (with a delay), so it is redone here under this run's lease.
    await resetWorkspace(ctx, { projectId: project.id, slug: project.slug });
    const { state, text } = await runEditAgent({
      db,
      log,
      run,
      project,
      root,
      emit,
      signal: jobSignal,
    });
    const summary = state.summary || text.trim().slice(0, 500) || 'No changes';
    await db
      .insert(messages)
      .values({ projectId: project.id, runId, role: 'assistant', content: summary });

    if (state.changed.size > 0) {
      const version = await createVersion(db, {
        projectId: project.id,
        files: state.changed,
        source: 'ai_run',
        summary,
        authorId: run.createdBy,
        assetsFromSources: true,
      }).catch(assetError);
      committed = true;
      await afterVersion(version);
    }
    await finish('succeeded');
    refreshSummary = true;
  } catch (err) {
    if (committed) {
      // Only recording the success failed; the version stands, so the run must not be failed or restored.
      log.error({ err, runId }, 'could not record run success');
      await finish('succeeded').catch((e: unknown) =>
        log.error({ err: e, runId }, 'could not record run success'),
      );
      return;
    }
    // Intake, plan, Figma import and generate errors can carry client material (prompt, parser output, design,
    // spec); log the name only.
    const noWorkspace = run.kind === 'intake' || run.kind === 'plan' || run.kind === 'figma_import';
    if (noWorkspace || run.kind === 'generate')
      log.error({ runId, name: err instanceof Error ? err.name : typeof err }, 'run failed');
    else log.error({ err, runId }, 'run failed');
    // Intake, plan and Figma import write no workspace files, so there is nothing to restore.
    if (!noWorkspace) {
      // Renewed first: a run that outlived its lease must not reset under another writer.
      const held = await acquireProjectLease(db, {
        projectId: project.id,
        writer,
        ttlMs: RUN_LEASE_MS,
      }).catch(() => false);
      const reset =
        held &&
        (await resetWorkspace(ctx, { projectId: project.id, slug: project.slug }).then(
          () => true,
          (e: unknown) => {
            log.error(
              { err: e, runId, projectId: project.id },
              'workspace reset after failed run failed',
            );
            return false;
          },
        ));
      if (!reset) {
        try {
          await ctx.boss.send(JOBS.workspaceReset, { projectId: project.id });
        } catch (e) {
          log.error({ err: e, runId }, 'could not queue workspace reset');
        }
      }
    }
    await finish('failed', err instanceof Error ? err.message : String(err)).catch((e: unknown) =>
      log.error({ err: e, runId }, 'could not record run failure'),
    );
  } finally {
    await releaseProjectLease(db, { projectId: project.id, writer });
    // D29g, after the generate run is finished and its lease released, so the follow-up edit run is not refused by
    // the one-active-run index or the lease. Generate has succeeded either way; a failure here is only logged.
    if (generatedSpecId)
      await startFigmaCustomRun(ctx, { projectId: project.id, specId: generatedSpecId }).catch(
        (e: unknown) =>
          log.error(
            { runId, name: e instanceof Error ? e.name : typeof e },
            'figma custom sections run not started',
          ),
      );
  }
  // After the lease is released: it writes no workspace files, so the next edit need not wait for it.
  // It logs its own failure and never throws.
  if (refreshSummary)
    await refreshChatSummary({
      db,
      log,
      runId,
      projectId: project.id,
      userId: run.createdBy,
    });
}

type Finish = (status: RunStatus, error?: string) => Promise<void>;

/** Loads the run, checks it may start and takes the lease; null when it was skipped or already finished. */
async function startRun(ctx: Ctx, runId: string, finish: Finish) {
  const { db, log } = ctx;
  const [row] = await db
    .select({ run: runs, project: projects })
    .from(runs)
    .innerJoin(projects, eq(runs.projectId, projects.id))
    .where(eq(runs.id, runId));
  if (!row) throw new Error(`run ${runId} not found`);
  const { run, project } = row;
  if (run.status !== 'queued') {
    log.warn({ runId, status: run.status }, 'run is not queued; skipping');
    return null;
  }

  // Same minimum role as the routes that start runs; membership can change while the run is queued.
  const role = run.createdBy ? await getProjectRole(db, project.id, run.createdBy) : null;
  if (role !== 'admin' && role !== 'member') {
    await finish('failed', 'You no longer have access to this project.');
    return null;
  }

  // Generate renders a template and calls no model, so it is never refused.
  if (run.kind !== 'generate' && run.createdBy) {
    const spent = await userSpendTodayUsd(db, run.createdBy);
    if (spent > DAILY_BUDGET_USD) {
      await finish(
        'failed',
        `Daily AI budget used up: $${spent.toFixed(2)} of $${DAILY_BUDGET_USD} today. It resets at 00:00 UTC.`,
      );
      return null;
    }
  }

  const writer = `run:${runId}`;
  if (
    !(await acquireProjectLease(db, {
      projectId: project.id,
      writer,
      ttlMs: RUN_LEASE_MS,
    }))
  ) {
    await finish('failed', 'Another edit is in progress on this project. Try again in a moment.');
    return null;
  }
  return { run, project, writer };
}

export async function failOrphanedRuns(ctx: Ctx): Promise<void> {
  const orphaned = await ctx.db
    .update(runs)
    .set({ status: 'failed', error: 'worker restarted during the run', finishedAt: new Date() })
    .where(eq(runs.status, 'running'))
    .returning({ id: runs.id, projectId: runs.projectId });
  for (const { id } of orphaned) await failedEvents(ctx.db, id, 'worker restarted during the run');
  if (orphaned.length) ctx.log.warn({ runs: orphaned.map((r) => r.id) }, 'failed orphaned runs');

  for (const { id, projectId } of orphaned) {
    // The dead run keeps the lease until its TTL runs out; free it so the reset can take it.
    await releaseProjectLease(ctx.db, { projectId, writer: `run:${id}` });
    const [project] = await ctx.db
      .select({ slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, projectId));
    if (!project) continue;
    const done = await resetUnderLease(ctx, {
      projectId,
      slug: project.slug,
      writer: `reset:orphan:${id}`,
    }).catch((err: unknown) => {
      ctx.log.error({ err, projectId }, 'workspace reset after orphaned run failed');
      return false;
    });
    if (!done) await ctx.boss.send(JOBS.workspaceReset, { projectId });
  }
  await failStrandedRuns(ctx);
}

async function failedEvents(db: Db, runId: string, message: string): Promise<void> {
  await appendRunEvent(db, runId, { type: 'error', message });
  await appendRunEvent(db, runId, { type: 'status', status: 'failed' });
  await appendRunEvent(db, runId, { type: 'done' });
}

// Web commits the run row before it enqueues the job; a run younger than this may still be getting its job.
export const ENQUEUE_GRACE_MS = 60_000;

/**
 * Fails queued runs that no job will ever start: web failed to enqueue, or the job was lost before the run
 * started. The run queue never retries, and a queued run blocks its project's next one.
 */
export async function failStrandedRuns(ctx: Ctx): Promise<void> {
  const queued = await ctx.db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(eq(runs.status, 'queued'), lt(runs.createdAt, new Date(Date.now() - ENQUEUE_GRACE_MS))),
    );
  const stranded: string[] = [];
  for (const { id } of queued) {
    // Runs at startup, before this worker takes jobs, so only a waiting job (state < active) can still start it.
    if ((await ctx.boss.findJobs(JOBS.run, { data: { runId: id }, queued: true })).length) continue;
    const [failed] = await ctx.db
      .update(runs)
      .set({ status: 'failed', error: START_FAILED_MESSAGE, finishedAt: new Date() })
      .where(and(eq(runs.id, id), eq(runs.status, 'queued')))
      .returning({ id: runs.id });
    if (!failed) continue;
    await failedEvents(ctx.db, id, START_FAILED_MESSAGE);
    stranded.push(id);
  }
  if (stranded.length) ctx.log.warn({ runs: stranded }, 'failed queued runs that have no job');
}

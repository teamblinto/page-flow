import { createHash } from 'node:crypto';
import path from 'node:path';
import { desc, eq } from 'drizzle-orm';
import type { PgBoss } from 'pg-boss';
import type { Logger } from 'pino';
import {
  acquireProjectLease,
  appendRunEvent,
  fileContents,
  messages,
  projectState,
  projects,
  releaseProjectLease,
  runs,
  versions,
  type Db,
} from '@page-flow/db';
import { JOBS, type JobPayloads, type RunEvent, type RunStatus } from '@page-flow/shared';
import { RUN_TIME_LIMIT_MS, runEditAgent } from '../agent/loop.js';
import { env } from '../env.js';

export type Ctx = { db: Db; boss: PgBoss; log: Logger };

const VERSION_WRITE_MARGIN_MS = 5 * 60_000;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

async function createVersion(
  db: Db,
  opts: {
    projectId: string;
    changed: Map<string, string>;
    summary: string;
    authorId: string | null;
  },
) {
  return db.transaction(async (tx) => {
    const rows = [...opts.changed].map(([p, content]) => ({
      path: p,
      hash: sha256(content),
      content,
    }));
    await tx
      .insert(fileContents)
      .values(rows.map(({ hash, content }) => ({ projectId: opts.projectId, hash, content })))
      .onConflictDoNothing();
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, opts.projectId))
      .for('update');
    const [parent] = await tx
      .select({ id: versions.id, number: versions.number, manifest: versions.manifest })
      .from(versions)
      .where(eq(versions.projectId, opts.projectId))
      .orderBy(desc(versions.number))
      .limit(1);
    // shortcut: with no parent the manifest holds only the changed files; fine until generate creates v1.
    const manifest = {
      ...parent?.manifest,
      ...Object.fromEntries(rows.map((r) => [r.path, r.hash])),
    };
    const [version] = await tx
      .insert(versions)
      .values({
        projectId: opts.projectId,
        parentId: parent?.id ?? null,
        number: (parent?.number ?? 0) + 1,
        source: 'ai_run',
        manifest,
        summary: opts.summary,
        authorId: opts.authorId,
      })
      .returning({ id: versions.id, number: versions.number });
    await tx
      .update(projectState)
      .set({ baseVersionId: version!.id, dirty: false })
      .where(eq(projectState.projectId, opts.projectId));
    return version!;
  });
}

export async function handleRun(
  ctx: Ctx,
  { runId }: JobPayloads['run'],
  jobSignal: AbortSignal,
): Promise<void> {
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
    return;
  }

  const emit = (e: RunEvent) => appendRunEvent(db, runId, e);
  const finish = async (status: RunStatus, error?: string) => {
    await db
      .update(runs)
      .set({ status, error: error ?? null, finishedAt: new Date() })
      .where(eq(runs.id, runId));
    if (error) await emit({ type: 'error', message: error });
    await emit({ type: 'status', status });
    await emit({ type: 'done' });
  };

  const writer = `run:${runId}`;
  if (
    !(await acquireProjectLease(db, {
      projectId: project.id,
      writer,
      ttlMs: RUN_TIME_LIMIT_MS + VERSION_WRITE_MARGIN_MS,
    }))
  ) {
    await finish('failed', 'Another edit is in progress on this project. Try again in a moment.');
    return;
  }

  try {
    await db
      .update(runs)
      .set({ status: 'running', startedAt: new Date() })
      .where(eq(runs.id, runId));
    await emit({ type: 'status', status: 'running' });

    if (run.kind !== 'edit') {
      await finish('failed', `"${run.kind}" runs are not implemented in the scaffold yet`);
      return;
    }

    const root = path.join(env.WORKSPACES_DIR, project.slug);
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
        changed: state.changed,
        summary,
        authorId: run.createdBy,
      });
      await emit({ type: 'version_created', versionId: version.id, number: version.number });
      await ctx.boss.send(JOBS.previewBuild, { projectId: project.id, versionId: version.id });
      await ctx.boss.send(JOBS.githubSync, { projectId: project.id }, { singletonKey: project.id });
    }
    await finish('succeeded');
  } catch (err) {
    // shortcut: the workspace is not restored to the last version on failure (needs materialisation).
    log.error({ err, runId }, 'run failed');
    await finish('failed', err instanceof Error ? err.message : String(err)).catch((e: unknown) =>
      log.error({ err: e, runId }, 'could not record run failure'),
    );
  } finally {
    await releaseProjectLease(db, { projectId: project.id, writer });
  }
}

export async function failOrphanedRuns(ctx: Ctx): Promise<void> {
  const orphaned = await ctx.db
    .update(runs)
    .set({ status: 'failed', error: 'worker restarted during the run', finishedAt: new Date() })
    .where(eq(runs.status, 'running'))
    .returning({ id: runs.id });
  for (const { id } of orphaned) {
    await appendRunEvent(ctx.db, id, { type: 'error', message: 'worker restarted during the run' });
    await appendRunEvent(ctx.db, id, { type: 'status', status: 'failed' });
    await appendRunEvent(ctx.db, id, { type: 'done' });
  }
  if (orphaned.length) ctx.log.warn({ runs: orphaned.map((r) => r.id) }, 'failed orphaned runs');
}

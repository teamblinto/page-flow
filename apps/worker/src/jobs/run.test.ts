// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createDb,
  createVersion,
  projectMembers,
  projectState,
  runEvents,
  projects,
  runs,
  user,
  versions,
} from '@page-flow/db';
import { JOBS } from '@page-flow/shared';
import { env } from '../env.js';
import { resetWorkspace } from '../workspace/materialize.js';
import { handleRun, type Ctx } from './run.js';

const agent = vi.hoisted(() => ({
  RUN_TIME_LIMIT_MS: 60_000,
  DAILY_BUDGET_USD: 10,
  runEditAgent: vi.fn<(opts: { root: string; signal?: AbortSignal }) => Promise<never>>(),
}));

vi.mock('../env.js', () => ({ env: {} }));
vi.mock('../agent/loop.js', () => agent);
vi.mock('../agent/intake.js', () => ({ runIntake: vi.fn() }));
vi.mock('../agent/plan.js', () => ({ runPlan: vi.fn() }));

const url = process.env.TEST_DATABASE_URL;

async function listFiles(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix + e.name;
    if (e.isDirectory()) out.push(...(await listFiles(path.join(dir, e.name), `${rel}/`)));
    else out.push(rel);
  }
  return out.sort();
}

describe.skipIf(!url)('handleRun failure', () => {
  const { db, pool } = createDb(url ?? '');
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const ctx = { db, boss: { send: vi.fn() }, log } as unknown as Ctx;
  const userId = randomUUID();
  const files = { 'src/a.ts': 'a1 · Grüße\r\n', 'src/b.ts': 'b1' };
  let base = '';

  async function setup() {
    const slug = `r-${randomUUID().slice(0, 8)}`;
    const [p] = await db
      .insert(projects)
      .values({ slug, name: 'Run', ownerId: userId, kitVersion: '0.0.0' })
      .returning();
    const projectId = p!.id;
    await db.insert(projectState).values({ projectId });
    await db.insert(projectMembers).values({ projectId, userId });
    const v = await createVersion(db, {
      projectId,
      files: new Map(Object.entries(files)),
      source: 'ai_run',
      summary: 's',
      authorId: null,
    });
    await resetWorkspace(ctx, { projectId, slug });
    const [run] = await db
      .insert(runs)
      .values({ projectId, kind: 'edit', createdBy: userId })
      .returning();
    return {
      projectId,
      slug,
      versionId: v.id,
      runId: run!.id,
      root: path.join(env.WORKSPACES_DIR, slug),
    };
  }

  // The agent edits, adds and deletes files, then fails.
  const failingAgent = () =>
    agent.runEditAgent.mockImplementationOnce(async ({ root }) => {
      await writeFile(path.join(root, 'src/a.ts'), 'half-edited');
      await writeFile(path.join(root, 'src/new.ts'), 'stray');
      await unlink(path.join(root, 'src/b.ts'));
      throw new Error('agent exploded');
    });

  const state = async (projectId: string, runId: string) => {
    const [s] = await db.select().from(projectState).where(eq(projectState.projectId, projectId));
    const [r] = await db.select().from(runs).where(eq(runs.id, runId));
    return { writer: s!.writer, status: r!.status, error: r!.error };
  };

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'pf-run-'));
    Object.assign(env, {
      WORKSPACES_DIR: path.join(base, 'workspaces'),
      ASSETS_DIR: path.join(base, 'assets'),
    });
    await mkdir(env.WORKSPACES_DIR);
    await mkdir(env.ASSETS_DIR);
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
  });

  afterAll(async () => {
    await pool.end();
    await rm(base, { recursive: true, force: true });
  });

  it('restores the workspace to the base version byte for byte', async () => {
    const { projectId, runId, root } = await setup();
    failingAgent();

    await handleRun(ctx, { runId }, new AbortController().signal);

    expect(await listFiles(root)).toEqual(Object.keys(files).sort());
    for (const [p, content] of Object.entries(files)) {
      expect((await readFile(path.join(root, p))).equals(Buffer.from(content))).toBe(true);
    }
    expect(await state(projectId, runId)).toEqual({
      writer: null,
      status: 'failed',
      error: 'agent exploded',
    });
  });

  it('fails cleanly and restores the workspace when shutdown aborts the run', async () => {
    const { projectId, runId, root } = await setup();
    const job = new AbortController();
    agent.runEditAgent.mockImplementationOnce(async ({ root: dir, signal }) => {
      await writeFile(path.join(dir, 'src/a.ts'), 'half-edited');
      await new Promise((resolve) => signal!.addEventListener('abort', resolve));
      throw signal!.reason as Error;
    });

    const done = handleRun(ctx, { runId }, job.signal);
    await vi.waitFor(async () =>
      expect(await readFile(path.join(root, 'src/a.ts'), 'utf8')).toBe('half-edited'),
    );
    // What pg-boss does to an active job when the drain timeout passes.
    job.abort(new Error('pg-boss shut down while active'));
    await done;

    expect(await listFiles(root)).toEqual(Object.keys(files).sort());
    expect(await readFile(path.join(root, 'src/a.ts'), 'utf8')).toBe(files['src/a.ts']);
    expect(await state(projectId, runId)).toEqual({
      writer: null,
      status: 'failed',
      error: 'pg-boss shut down while active',
    });
  });

  it('keeps the run failure and releases the lease when the reset fails', async () => {
    const { projectId, versionId, runId } = await setup();
    // A manifest path the materialiser rejects makes resetWorkspace throw; set during the run, so the reset
    // before the agent still works.
    agent.runEditAgent.mockImplementationOnce(async () => {
      const [row] = await db.select().from(versions).where(eq(versions.id, versionId));
      await db
        .update(versions)
        .set({ manifest: { ...row!.manifest, 'src/../evil.ts': row!.manifest['src/a.ts']! } })
        .where(eq(versions.id, versionId));
      throw new Error('agent exploded');
    });
    log.error.mockClear();

    await handleRun(ctx, { runId }, new AbortController().signal);

    expect(await state(projectId, runId)).toEqual({
      writer: null,
      status: 'failed',
      error: 'agent exploded',
    });
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ runId, projectId }),
      'workspace reset after failed run failed',
    );
    expect(ctx.boss.send).toHaveBeenCalledWith(JOBS.workspaceReset, { projectId });
  });

  it("starts a retry from the base version even when the failed run's restore did not happen", async () => {
    const { projectId, runId: failedId, root } = await setup();
    await db.update(runs).set({ status: 'failed' }).where(eq(runs.id, failedId));
    // Leftovers of the failed run, as if its reset failed and was only queued.
    await writeFile(path.join(root, 'src/a.ts'), 'half-edited');
    await writeFile(path.join(root, 'src/new.ts'), 'stray');
    await unlink(path.join(root, 'src/b.ts'));
    const [retry] = await db
      .insert(runs)
      .values({ projectId, kind: 'edit', createdBy: userId, retryOfRunId: failedId })
      .returning();
    const start: Record<string, string> = {};
    agent.runEditAgent.mockImplementationOnce(async ({ root: dir }) => {
      for (const p of await listFiles(dir)) start[p] = await readFile(path.join(dir, p), 'utf8');
      throw new Error('stop after capture');
    });

    await handleRun(ctx, { runId: retry!.id }, new AbortController().signal);

    expect(start).toEqual(files);
  });

  it('fails without touching the workspace when the creator has lost project access', async () => {
    const { projectId, runId, root } = await setup();
    await db.delete(projectMembers).where(eq(projectMembers.projectId, projectId));
    agent.runEditAgent.mockClear();
    await writeFile(path.join(root, 'src/a.ts'), 'local');

    await handleRun(ctx, { runId }, new AbortController().signal);

    expect(await state(projectId, runId)).toEqual({
      writer: null,
      status: 'failed',
      error: 'You no longer have access to this project.',
    });
    expect(agent.runEditAgent).not.toHaveBeenCalled();
    expect(await readFile(path.join(root, 'src/a.ts'), 'utf8')).toBe('local');
    expect(await db.select().from(versions).where(eq(versions.projectId, projectId))).toHaveLength(
      1,
    );
    const events = await db
      .select()
      .from(runEvents)
      .where(eq(runEvents.runId, runId))
      .orderBy(asc(runEvents.seq));
    expect(events.map((e) => e.payload)).toEqual([
      { type: 'error', message: 'You no longer have access to this project.' },
      { type: 'status', status: 'failed' },
      { type: 'done' },
    ]);
  });
});

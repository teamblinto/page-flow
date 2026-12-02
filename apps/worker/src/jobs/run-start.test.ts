// No database: the DB helpers, the agent and the workspace are mocked, so these run everywhere.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JOBS } from '@page-flow/shared';
import { failStrandedRuns, handleRun, START_FAILED_MESSAGE, type Ctx } from './run.js';

const m = vi.hoisted(() => ({
  appendRunEvent: vi.fn(async (..._args: unknown[]) => 1),
  getProjectRole: vi.fn(async (): Promise<string | null> => 'member'),
  userSpendTodayUsd: vi.fn(async () => 0),
  acquireProjectLease: vi.fn(async () => true),
  releaseProjectLease: vi.fn(async () => {}),
  createVersion: vi.fn(async () => ({ id: 'v2', number: 2 })),
  resetWorkspace: vi.fn(async () => {}),
  runGenerate: vi.fn(async () => ({ id: 'v1', number: 1 })),
  runEditAgent: vi.fn(),
}));

vi.mock('@page-flow/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@page-flow/db')>()),
  appendRunEvent: m.appendRunEvent,
  getProjectRole: m.getProjectRole,
  userSpendTodayUsd: m.userSpendTodayUsd,
  acquireProjectLease: m.acquireProjectLease,
  releaseProjectLease: m.releaseProjectLease,
  createVersion: m.createVersion,
}));
vi.mock('../env.js', () => ({ env: { WORKSPACES_DIR: '/ws' } }));
vi.mock('../agent/loop.js', () => ({
  RUN_TIME_LIMIT_MS: 60_000,
  DAILY_BUDGET_USD: 10,
  runEditAgent: m.runEditAgent,
}));
vi.mock('../agent/intake.js', () => ({ runIntake: vi.fn() }));
vi.mock('../agent/plan.js', () => ({ runPlan: vi.fn() }));
vi.mock('../agent/chat-summary.js', () => ({ refreshChatSummary: vi.fn() }));
vi.mock('../workspace/materialize.js', () => ({ resetWorkspace: m.resetWorkspace }));
vi.mock('./generate.js', () => ({ runGenerate: m.runGenerate }));
vi.mock('./workspace-reset.js', () => ({ resetUnderLease: vi.fn() }));

const project = { id: 'p1', slug: 'site', kitVersion: '0.0.0' };
const runRow = (kind: string) => ({
  id: '00000000-0000-4000-8000-000000000001',
  projectId: 'p1',
  kind,
  status: 'queued',
  createdBy: 'u1',
  retryOfRunId: null,
});

/** A Drizzle stand-in: each select resolves to the next queued result; updates record their values. */
function fakeDb(selects: unknown[][], returning: unknown[] = []) {
  const updates: Record<string, unknown>[] = [];
  const result = () => {
    const rows = selects.shift();
    return rows ? Promise.resolve(rows) : Promise.reject(new Error('db blip'));
  };
  const chain = { innerJoin: () => chain, where: result };
  const db = {
    select: () => ({ from: () => chain }),
    update: () => ({
      set: (v: Record<string, unknown>) => {
        updates.push(v);
        return {
          where: () => Object.assign(Promise.resolve(), { returning: async () => returning }),
        };
      },
    }),
    insert: () => ({ values: async () => {} }),
  };
  return { db, updates };
}

const events = () => m.appendRunEvent.mock.calls.map((c) => c[2]);

function ctxWith(db: unknown, boss: Record<string, unknown> = {}) {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { db, boss: { send: vi.fn(async () => 'job'), ...boss }, log } as unknown as Ctx;
}

beforeEach(() => vi.clearAllMocks());

describe('handleRun before the lease', () => {
  it('fails the run instead of leaving it queued when a check errors', async () => {
    const run = runRow('edit');
    const { db, updates } = fakeDb([[{ run, project }]]);
    m.getProjectRole.mockRejectedValueOnce(new Error('connection reset'));

    await handleRun(ctxWith(db), { runId: run.id }, new AbortController().signal);

    expect(updates).toEqual([
      expect.objectContaining({ status: 'failed', error: START_FAILED_MESSAGE }),
    ]);
    expect(events()).toEqual([
      { type: 'error', message: START_FAILED_MESSAGE },
      { type: 'status', status: 'failed' },
      { type: 'done' },
    ]);
    expect(m.acquireProjectLease).not.toHaveBeenCalled();
  });

  it('does not throw when recording the failure fails too', async () => {
    const run = runRow('edit');
    const { db } = fakeDb([]);
    m.appendRunEvent.mockRejectedValue(new Error('still down'));
    const ctx = ctxWith(db);

    await expect(
      handleRun(ctx, { runId: run.id }, new AbortController().signal),
    ).resolves.toBeUndefined();
    expect(ctx.log.error).toHaveBeenCalledWith(expect.anything(), 'could not record run failure');
    m.appendRunEvent.mockResolvedValue(1);
  });
});

describe('handleRun after a version is committed', () => {
  it('succeeds a generate run whose reset and job sends fail', async () => {
    const run = runRow('generate');
    const { db, updates } = fakeDb([[{ run, project }]]);
    m.resetWorkspace.mockRejectedValueOnce(new Error('disk full'));
    const ctx = ctxWith(db, { send: vi.fn().mockRejectedValue(new Error('queue down')) });

    await handleRun(ctx, { runId: run.id }, new AbortController().signal);

    expect(updates.at(-1)).toEqual(expect.objectContaining({ status: 'succeeded' }));
    expect(ctx.boss.send).toHaveBeenCalledWith(JOBS.workspaceReset, { projectId: 'p1' });
    expect(ctx.boss.send).toHaveBeenCalledWith(JOBS.previewBuild, {
      projectId: 'p1',
      versionId: 'v1',
    });
    expect(events()).toContainEqual({ type: 'version_created', versionId: 'v1', number: 1 });
    expect(m.releaseProjectLease).toHaveBeenCalled();
  });

  it('resets the workspace before every edit, not only retries', async () => {
    const run = runRow('edit');
    const { db, updates } = fakeDb([[{ run, project }]]);
    const order: string[] = [];
    m.resetWorkspace.mockImplementation(async () => void order.push('reset'));
    m.runEditAgent.mockImplementationOnce(async () => {
      order.push('agent');
      return { state: { summary: 'done', changed: new Map([['a', 'b']]) }, text: '' };
    });

    await handleRun(ctxWith(db), { runId: run.id }, new AbortController().signal);

    expect(order).toEqual(['reset', 'agent', 'reset']);
    expect(updates.at(-1)).toEqual(expect.objectContaining({ status: 'succeeded' }));
    m.resetWorkspace.mockReset();
  });
});

describe('failStrandedRuns', () => {
  it('fails only queued runs that have no waiting job', async () => {
    const { db, updates } = fakeDb([[{ id: 'lost' }, { id: 'waiting' }]], [{ id: 'lost' }]);
    const findJobs = vi.fn(async (_name: string, opts: { data: { runId: string } }) =>
      opts.data.runId === 'waiting' ? [{ id: 'job' }] : [],
    );

    await failStrandedRuns(ctxWith(db, { findJobs }));

    expect(findJobs).toHaveBeenCalledWith(JOBS.run, { data: { runId: 'lost' }, queued: true });
    expect(updates).toHaveLength(1);
    expect(m.appendRunEvent.mock.calls.map((c) => c[1])).toEqual(['lost', 'lost', 'lost']);
  });
});

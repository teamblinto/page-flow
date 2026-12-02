// The handleRun suite runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createDb,
  insertPageSpec,
  pageSpecs,
  projectMembers,
  projectState,
  projects,
  readVersionFiles,
  runEvents,
  runs,
  user,
  versions,
} from '@page-flow/db';
import { JOBS, type PageSpec } from '@page-flow/shared';
import { env } from '../env.js';
import { readTemplate } from './generate.js';
import { handleRun, type Ctx } from './run.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_DIR = path.resolve(here, '../../../../infra/project-template');

vi.mock('../env.js', () => ({ env: {} }));
vi.mock('../agent/loop.js', () => ({ RUN_TIME_LIMIT_MS: 60_000, runEditAgent: vi.fn() }));
vi.mock('../agent/intake.js', () => ({ runIntake: vi.fn() }));
vi.mock('../agent/plan.js', () => ({ runPlan: vi.fn() }));

const url = process.env.TEST_DATABASE_URL;
const KIT = '0.0.0-fixture';

const spec: PageSpec = {
  schemaVersion: 1,
  sections: [{ component: 'Hero', props: { headline: 'Spring <sale> {now}' } }],
  theme: { color: { primary: { value: '#0a84ff' } } },
};

describe('readTemplate', () => {
  it('keys files by POSIX path and pins the kit version in package.json only', async () => {
    const files = await readTemplate(TEMPLATE_DIR, KIT);
    expect(files.has('src/main.tsx')).toBe(true);
    expect(JSON.parse(files.get('package.json')!).dependencies['@page-flow/lp-kit']).toBe(KIT);
    expect([...files.values()].join('')).not.toContain('{{kitVersion}}');
  });
});

describe.skipIf(!url)('handleRun generate', () => {
  const { db, pool } = createDb(url ?? '');
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const send = vi.fn();
  const ctx = { db, boss: { send }, log } as unknown as Ctx;
  const userId = randomUUID();
  let base = '';

  async function setup(approve: boolean) {
    const slug = `g-${randomUUID().slice(0, 8)}`;
    const [p] = await db
      .insert(projects)
      .values({ slug, name: 'Gen', ownerId: userId, kitVersion: KIT })
      .returning();
    const projectId = p!.id;
    await db.insert(projectState).values({ projectId });
    await db.insert(projectMembers).values({ projectId, userId });
    const { id: specId } = await insertPageSpec(db, { projectId, briefId: null, spec });
    if (approve)
      await db
        .update(pageSpecs)
        .set({ status: 'approved', approvedBy: userId, approvedAt: new Date() })
        .where(eq(pageSpecs.id, specId));
    const [run] = await db
      .insert(runs)
      .values({ projectId, kind: 'generate', createdBy: userId })
      .returning();
    return { projectId, slug, runId: run!.id };
  }

  const events = async (runId: string) =>
    (
      await db
        .select()
        .from(runEvents)
        .where(eq(runEvents.runId, runId))
        .orderBy(asc(runEvents.seq))
    ).map((e) => e.payload);

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'pf-gen-'));
    Object.assign(env, {
      KITS_DIR: path.resolve(here, '../kit/test-kits'),
      PROJECT_TEMPLATE_DIR: TEMPLATE_DIR,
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

  it('turns the approved spec into version 1 with template and page files', async () => {
    const { projectId, slug, runId } = await setup(true);
    send.mockClear();

    await handleRun(ctx, { runId }, new AbortController().signal);

    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run).toMatchObject({ status: 'succeeded', error: null });
    const [version] = await db.select().from(versions).where(eq(versions.projectId, projectId));
    expect(version).toMatchObject({ number: 1, source: 'generate', authorId: userId });

    const { files } = await readVersionFiles(db, { projectId, versionId: version!.id });
    expect([...files.keys()].sort()).toEqual([
      'eslint.config.js',
      'index.html',
      'package.json',
      'src/App.tsx',
      'src/index.css',
      'src/main.tsx',
      'src/theme.css',
      'tsconfig.json',
      'vite.config.ts',
    ]);
    expect(JSON.parse(files.get('package.json')!).dependencies['@page-flow/lp-kit']).toBe(KIT);
    expect(files.get('src/App.tsx')).toContain('Hero');
    expect(files.get('src/theme.css')).toContain('--color-primary: #0a84ff;');

    // The workspace now holds version 1.
    expect(await readFile(path.join(env.WORKSPACES_DIR, slug, 'src/App.tsx'), 'utf8')).toBe(
      files.get('src/App.tsx'),
    );
    const [state] = await db
      .select()
      .from(projectState)
      .where(eq(projectState.projectId, projectId));
    expect(state).toMatchObject({ baseVersionId: version!.id, writer: null });

    expect(send).toHaveBeenCalledWith(JOBS.previewBuild, { projectId, versionId: version!.id });
    expect(send).toHaveBeenCalledWith(JOBS.githubSync, { projectId }, { singletonKey: projectId });
    const evs = await events(runId);
    expect(evs).toContainEqual({ type: 'version_created', versionId: version!.id, number: 1 });
    // No spec copy reaches the run events.
    expect(JSON.stringify(evs)).not.toContain('Spring');
  });

  it('fails without an approved spec and writes no version', async () => {
    const { projectId, runId } = await setup(false);
    send.mockClear();

    await handleRun(ctx, { runId }, new AbortController().signal);

    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run).toMatchObject({ status: 'failed' });
    expect(await db.select().from(versions).where(eq(versions.projectId, projectId))).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    const [state] = await db
      .select()
      .from(projectState)
      .where(eq(projectState.projectId, projectId));
    expect(state!.writer).toBeNull();
  });
});

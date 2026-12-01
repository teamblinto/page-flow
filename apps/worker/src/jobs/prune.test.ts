// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { randomUUID } from 'node:crypto';
import {
  lstat,
  lutimes,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createDb,
  createVersion,
  deployments,
  figmaCache,
  projects,
  runEvents,
  runs,
  shareLinks,
  user,
} from '@page-flow/db';
import { FIGMA_LIMITS } from '@page-flow/shared';
import { env } from '../env.js';
import { handlePrune, pruneFigmaJobDirs } from './prune.js';
import type { Ctx } from './run.js';

vi.mock('../env.js', () => ({ env: {} }));

const url = process.env.TEST_DATABASE_URL;
const DAY = 86_400_000;

describe('pruneFigmaJobDirs', () => {
  const MAX_AGE = 2 * FIGMA_LIMITS.importTimeoutMs;
  let base = '';
  let ws = '';
  const now = Date.now();
  const old = new Date(now - MAX_AGE - 60_000);
  const recent = new Date(now - MAX_AGE + 60_000);
  const figma = () => path.join(ws, '.figma');
  const age = (p: string, t: Date) => utimes(p, t, t);

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'pf-prune-figma-'));
  });
  afterAll(() => rm(base, { recursive: true, force: true }));

  async function outside() {
    const dir = path.join(base, `outside-${randomUUID()}`);
    await mkdir(dir);
    await writeFile(path.join(dir, 'keep'), 'x');
    return dir;
  }

  it('removes .figma entries older than twice the import timeout and keeps recent ones', async () => {
    ws = await mkdtemp(path.join(base, 'ws-'));
    const stale = path.join(figma(), randomUUID());
    const live = path.join(figma(), randomUUID());
    await mkdir(stale, { recursive: true });
    await mkdir(live);
    await writeFile(path.join(stale, '0.img'), 'bytes');
    await writeFile(path.join(live, '0.img'), 'bytes');
    await writeFile(path.join(figma(), 'stray'), 'x');
    await age(stale, old);
    await age(live, recent);
    await age(path.join(figma(), 'stray'), old);
    // A project workspace next to .figma, however old, is never touched.
    await mkdir(path.join(ws, 'some-project'));
    await age(path.join(ws, 'some-project'), old);

    expect(await pruneFigmaJobDirs(ws, now)).toBe(2);
    expect(await readdir(figma())).toEqual([path.basename(live)]);
    expect(await readdir(live)).toEqual(['0.img']);
    expect((await readdir(ws)).sort()).toEqual(['.figma', 'some-project']);
  });

  it('removes an old symlink itself, never its target, and never follows links inside a folder', async () => {
    ws = await mkdtemp(path.join(base, 'ws-'));
    const target = await outside();
    await mkdir(figma());
    const link = path.join(figma(), randomUUID());
    await symlink(target, link);
    await lutimes(link, old, old);
    const job = path.join(figma(), randomUUID());
    await mkdir(job);
    await symlink(target, path.join(job, 'escape'));
    await age(job, old);

    expect(await pruneFigmaJobDirs(ws, now)).toBe(2);
    expect(await readdir(figma())).toEqual([]);
    expect(await readFile(path.join(target, 'keep'), 'utf8')).toBe('x');
  });

  it('does nothing when .figma is a symlink or missing', async () => {
    ws = await mkdtemp(path.join(base, 'ws-'));
    expect(await pruneFigmaJobDirs(ws, now)).toBe(0);
    const target = await outside();
    await age(path.join(target, 'keep'), old);
    await symlink(target, figma());
    expect(await pruneFigmaJobDirs(ws, now)).toBe(0);
    expect(await readdir(target)).toEqual(['keep']);
    expect((await lstat(figma())).isSymbolicLink()).toBe(true);
  });
});

describe.skipIf(!url)('prune job', () => {
  const { db, pool } = createDb(url ?? '');
  const ctx = { db, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as unknown as Ctx;
  const userId = randomUUID();
  let base = '';

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'pf-prune-'));
    Object.assign(env, {
      PREVIEWS_DIR: path.join(base, 'previews'),
      WORKSPACES_DIR: path.join(base, 'workspaces'),
    });
    await mkdir(env.PREVIEWS_DIR);
    await mkdir(env.WORKSPACES_DIR);
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
  });

  afterAll(async () => {
    await pool.end();
    await rm(base, { recursive: true, force: true });
  });

  it('deletes old preview builds except current and those a live share link points at', async () => {
    const slug = `p-${randomUUID().slice(0, 8)}`;
    const [p] = await db
      .insert(projects)
      .values({ slug, name: 'P', ownerId: userId, kitVersion: '0.0.0' })
      .returning();
    const projectId = p!.id;
    const v = [];
    for (let i = 1; i <= 5; i++) {
      v.push(
        await createVersion(db, {
          projectId,
          files: new Map([['a.ts', String(i)]]),
          source: 'ai_run',
          summary: 's',
          authorId: null,
        }),
      );
    }
    const projectDir = path.join(env.PREVIEWS_DIR, slug);
    for (let n = 1; n <= 5; n++) {
      await mkdir(path.join(projectDir, String(n)), { recursive: true });
      await writeFile(path.join(projectDir, String(n), 'index.html'), `v${n}`);
    }
    await symlink('4', path.join(projectDir, 'current'));
    // A path a tampered row might hold; the job must never follow it.
    const outside = path.join(base, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'keep'), 'x');

    const old = new Date(Date.now() - 31 * DAY);
    const rows = await db
      .insert(deployments)
      .values([
        { projectId, versionId: v[0]!.id, path: `${slug}/1`, status: 'ready', createdAt: old },
        { projectId, versionId: v[1]!.id, path: '../outside', status: 'ready', createdAt: old },
        { projectId, versionId: v[2]!.id, path: `${slug}/3`, status: 'ready', createdAt: old },
        { projectId, versionId: v[3]!.id, path: `${slug}/4`, status: 'ready', createdAt: old },
        { projectId, versionId: v[4]!.id, path: `${slug}/5`, status: 'ready' },
      ])
      .returning({ id: deployments.id });
    const link = { projectId, tokenHash: '', createdBy: userId };
    await db.insert(shareLinks).values([
      // Active: keeps build 1.
      {
        ...link,
        tokenHash: randomUUID(),
        versionId: v[0]!.id,
        expiresAt: new Date(Date.now() + DAY),
      },
      // Revoked and expired links keep nothing.
      {
        ...link,
        tokenHash: randomUUID(),
        versionId: v[2]!.id,
        expiresAt: new Date(Date.now() + DAY),
        revokedAt: new Date(),
      },
      {
        ...link,
        tokenHash: randomUUID(),
        versionId: v[1]!.id,
        expiresAt: new Date(Date.now() - DAY),
      },
    ]);

    await handlePrune(ctx);
    await handlePrune(ctx); // a rerun is a no-op

    expect((await readdir(projectDir)).sort()).toEqual(['1', '4', '5', 'current']);
    expect(await readdir(outside)).toEqual(['keep']);
    const statuses = await db
      .select({ id: deployments.id, status: deployments.status })
      .from(deployments)
      .where(
        inArray(
          deployments.id,
          rows.map((r) => r.id),
        ),
      );
    const byId = new Map(statuses.map((s) => [s.id, s.status]));
    expect(rows.map((r) => byId.get(r.id))).toEqual([
      'ready',
      'pruned',
      'pruned',
      'ready',
      'ready',
    ]);
  });

  it('skips a project whose current link is missing', async () => {
    const slug = `q-${randomUUID().slice(0, 8)}`;
    const [p] = await db
      .insert(projects)
      .values({ slug, name: 'Q', ownerId: userId, kitVersion: '0.0.0' })
      .returning();
    const ver = await createVersion(db, {
      projectId: p!.id,
      files: new Map([['a.ts', 'x']]),
      source: 'ai_run',
      summary: 's',
      authorId: null,
    });
    await mkdir(path.join(env.PREVIEWS_DIR, slug, '1'), { recursive: true });
    await db.insert(deployments).values({
      projectId: p!.id,
      versionId: ver.id,
      path: `${slug}/1`,
      status: 'ready',
      createdAt: new Date(Date.now() - 31 * DAY),
    });
    await handlePrune(ctx);
    expect(await readdir(path.join(env.PREVIEWS_DIR, slug))).toEqual(['1']);
  });

  it('deletes run_events older than 30 days and keeps recent ones', async () => {
    const [p] = await db
      .insert(projects)
      .values({
        slug: `e-${randomUUID().slice(0, 8)}`,
        name: 'E',
        ownerId: userId,
        kitVersion: '0.0.0',
      })
      .returning();
    const [run] = await db.insert(runs).values({ projectId: p!.id, kind: 'edit' }).returning();
    const ev = { runId: run!.id, type: 'log', payload: {} };
    await db.insert(runEvents).values([
      { ...ev, seq: 1, createdAt: new Date(Date.now() - 31 * DAY) },
      { ...ev, seq: 2, createdAt: new Date(Date.now() - 29 * DAY) },
      { ...ev, seq: 3 },
    ]);
    await handlePrune(ctx);
    const left = await db
      .select({ seq: runEvents.seq })
      .from(runEvents)
      .where(eq(runEvents.runId, run!.id));
    expect(left.map((r) => r.seq).sort()).toEqual([2, 3]);
  });

  it('removes stale per-job Figma folders under WORKSPACES_DIR', async () => {
    const stale = path.join(env.WORKSPACES_DIR, '.figma', randomUUID());
    await mkdir(stale, { recursive: true });
    const t = new Date(Date.now() - 2 * FIGMA_LIMITS.importTimeoutMs - 60_000);
    await utimes(stale, t, t);
    await handlePrune(ctx);
    expect(await readdir(path.join(env.WORKSPACES_DIR, '.figma'))).toEqual([]);
  });

  it('deletes Figma cache rows older than 30 days and keeps recent ones', async () => {
    const [p] = await db
      .insert(projects)
      .values({
        slug: `f-${randomUUID().slice(0, 8)}`,
        name: 'F',
        ownerId: userId,
        kitVersion: '0.0.0',
      })
      .returning();
    const row = { projectId: p!.id, fileKey: 'AbCdEf012345', nodeId: '', body: {} };
    await db.insert(figmaCache).values([
      { ...row, version: 'old', kind: 'styles', createdAt: new Date(Date.now() - 31 * DAY) },
      { ...row, version: 'new', kind: 'styles', createdAt: new Date(Date.now() - 29 * DAY) },
    ]);
    await handlePrune(ctx);
    const left = await db
      .select({ version: figmaCache.version })
      .from(figmaCache)
      .where(eq(figmaCache.projectId, p!.id));
    expect(left.map((r) => r.version)).toEqual(['new']);
  });
});

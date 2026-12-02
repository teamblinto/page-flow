// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq, TransactionRollbackError } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  acquireProjectLease,
  assets,
  createDb,
  createVersion,
  projectState,
  projects,
  runs,
  user,
  versions,
  type Db,
} from '@page-flow/db';
import { env } from '../env.js';
import { failOrphanedRuns, type Ctx } from '../jobs/run.js';
import { handleWorkspaceReset } from '../jobs/workspace-reset.js';
import { materializeVersion } from './materialize.js';

vi.mock('../env.js', () => ({ env: {} }));
vi.mock('../agent/intake.js', () => ({ runIntake: vi.fn() }));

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

describe.skipIf(!url)('workspace materialiser', () => {
  const { db, pool } = createDb(url ?? '');
  const ctx = {
    db,
    boss: { send: vi.fn(), findJobs: vi.fn(async () => []) },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Ctx;
  const userId = randomUUID();
  const assetBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x0d, 0x0a]);
  const assetSha = createHash('sha256').update(assetBytes).digest('hex');
  const assetPath = `public/assets/${assetSha}.png`;
  let base = '';

  async function newProject() {
    const slug = `m-${randomUUID().slice(0, 8)}`;
    const [p] = await db
      .insert(projects)
      .values({ slug, name: 'Materialise', ownerId: userId, kitVersion: '0.0.0' })
      .returning();
    await db.insert(projectState).values({ projectId: p!.id });
    return { projectId: p!.id, slug };
  }

  const version = (projectId: string, files: Record<string, string>, withAssets: string[] = []) =>
    createVersion(db, {
      projectId,
      files: new Map(Object.entries(files)),
      source: 'ai_run',
      summary: 's',
      authorId: null,
      assets: withAssets,
    });

  /** A `ready` processed image row; the caller decides what lands on disk. */
  const readyAsset = (projectId: string) =>
    db.insert(assets).values({
      projectId,
      hash: 'f'.repeat(64),
      size: assetBytes.length,
      mime: 'image/png',
      filename: 'logo.png',
      path: `raw/${projectId}/x.png`,
      status: 'ready',
      processedHash: assetSha,
      processedMime: 'image/png',
    });
  const processedDir = (projectId: string) => path.join(env.ASSETS_DIR, 'processed', projectId);

  /** Version with one asset whose file on disk is whatever `place` writes. */
  async function assetVersion(place: (dir: string) => Promise<void>) {
    const { projectId, slug } = await newProject();
    await readyAsset(projectId);
    await mkdir(processedDir(projectId), { recursive: true });
    await place(processedDir(projectId));
    const v = await version(projectId, { 'src/a.ts': 'a' }, [assetSha]);
    const parent = path.join(base, 'guard', slug);
    const targetDir = path.join(parent, 'ws');
    await mkdir(targetDir, { recursive: true });
    await writeFile(path.join(targetDir, 'keep.txt'), 'keep');
    return { projectId, slug, versionId: v.id, parent, targetDir };
  }

  const workspace = (slug: string) => path.join(env.WORKSPACES_DIR, slug);

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'pf-materialize-'));
    Object.assign(env, {
      WORKSPACES_DIR: path.join(base, 'workspaces'),
      ASSETS_DIR: path.join(base, 'assets'),
    });
    await mkdir(env.WORKSPACES_DIR);
    await mkdir(env.ASSETS_DIR);
    await writeFile(path.join(env.ASSETS_DIR, `${assetSha}.png`), 'decoy outside any project');
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
  });

  afterAll(async () => {
    await pool.end();
    await rm(base, { recursive: true, force: true });
  });

  it('round-trips a version byte for byte, assets included', async () => {
    const { projectId, slug } = await newProject();
    await readyAsset(projectId);
    await mkdir(processedDir(projectId), { recursive: true });
    await writeFile(path.join(processedDir(projectId), `${assetSha}.png`), assetBytes);
    const files = {
      'index.html': '<!doctype html>\n<div id="root"></div>\n',
      'src/App.tsx': 'export default () => <h1>Grüße · 你好 · 🚀</h1>;\r\n',
      'src/sections/custom/Deep.tsx': '',
    };
    const v = await version(projectId, files, [assetSha]);

    const targetDir = path.join(base, 'out', slug);
    await materializeVersion(ctx, { projectId, slug, versionId: v.id, targetDir });

    expect(await listFiles(targetDir)).toEqual([...Object.keys(files), assetPath].sort());
    for (const [p, content] of Object.entries(files)) {
      expect((await readFile(path.join(targetDir, p))).equals(Buffer.from(content))).toBe(true);
    }
    expect((await readFile(path.join(targetDir, assetPath))).equals(assetBytes)).toBe(true);
    expect(await readdir(path.join(base, 'out'))).toEqual([slug]);
  });

  it("never reads another project's assets or the pre-D20 layout", async () => {
    const t = await assetVersion(async () => {});
    const { projectId: owner } = await newProject();
    await mkdir(processedDir(owner), { recursive: true });
    await writeFile(path.join(processedDir(owner), `${assetSha}.png`), assetBytes);
    await mkdir(path.join(env.ASSETS_DIR, t.projectId), { recursive: true });
    await writeFile(path.join(env.ASSETS_DIR, t.projectId, `${assetSha}.png`), assetBytes);

    await expect(materializeVersion(ctx, t)).rejects.toThrow(`asset ${assetSha}.png is missing`);
    expect(await listFiles(t.parent)).toEqual(['ws/keep.txt']);
  });

  it('refuses a swapped asset file and leaves the target untouched', async () => {
    const t = await assetVersion((dir) =>
      writeFile(path.join(dir, `${assetSha}.png`), 'CLIENT-SECRET swapped in'),
    );
    const err = await materializeVersion(ctx, t).catch((e: Error) => e);
    expect((err as Error).message).toBe(`asset ${assetSha}.png does not match its manifest hash`);
    expect(await listFiles(t.parent)).toEqual(['ws/keep.txt']);
  });

  it('refuses a symlinked asset and leaves the target untouched', async () => {
    const t = await assetVersion(async (dir) => {
      const outside = path.join(base, `outside-${randomUUID()}.png`);
      await writeFile(outside, assetBytes);
      await symlink(outside, path.join(dir, `${assetSha}.png`));
    });
    await expect(materializeVersion(ctx, t)).rejects.toThrow(
      `asset ${assetSha}.png is not a regular file`,
    );
    expect(await listFiles(t.parent)).toEqual(['ws/keep.txt']);
  });

  it.each(['src/../../evil.ts', 'src/./a.ts', 'public/assets/../../../evil.png'])(
    'rejects the manifest path %s and leaves the target untouched',
    async (bad) => {
      const { projectId, slug } = await newProject();
      const v = await version(projectId, { 'src/ok.ts': 'ok' });
      const [row] = await db.select().from(versions).where(eq(versions.id, v.id));
      await db
        .update(versions)
        .set({ manifest: { ...row!.manifest, [bad]: row!.manifest['src/ok.ts']! } })
        .where(eq(versions.id, v.id));
      const parent = path.join(base, 'bad', slug);
      const targetDir = path.join(parent, 'ws');
      await mkdir(targetDir, { recursive: true });
      await writeFile(path.join(targetDir, 'keep.txt'), 'keep');

      await expect(
        materializeVersion(ctx, { projectId, slug, versionId: v.id, targetDir }),
      ).rejects.toThrow(/not canonical|escapes/);
      expect(await listFiles(parent)).toEqual(['ws/keep.txt']);
    },
  );

  it('workspace-reset replaces the workspace with the base version under a lease', async () => {
    const { projectId, slug } = await newProject();
    await version(projectId, { 'src/a.ts': 'a1', 'src/b.ts': 'b1' });
    await mkdir(path.join(workspace(slug), 'src'), { recursive: true });
    await writeFile(path.join(workspace(slug), 'src/a.ts'), 'half-edited');
    await writeFile(path.join(workspace(slug), 'extra.txt'), 'stray');

    await handleWorkspaceReset(ctx, { projectId }, randomUUID());

    expect(await listFiles(workspace(slug))).toEqual(['src/a.ts', 'src/b.ts']);
    expect(await readFile(path.join(workspace(slug), 'src/a.ts'), 'utf8')).toBe('a1');
    const [state] = await db
      .select()
      .from(projectState)
      .where(eq(projectState.projectId, projectId));
    expect(state!.writer).toBeNull();
  });

  it('reset removes staging directories a crash left behind for that slug only', async () => {
    const { projectId, slug } = await newProject();
    await version(projectId, { 'src/a.ts': 'a1' });
    const stale = [`.${slug}.${randomUUID()}.new`, `.${slug}.${randomUUID()}.old`];
    const other = `.x${slug}.${randomUUID()}.new`;
    for (const d of [...stale, other]) {
      await mkdir(path.join(env.WORKSPACES_DIR, d, 'src'), { recursive: true });
      await writeFile(path.join(env.WORKSPACES_DIR, d, 'src/a.ts'), 'half');
    }

    await handleWorkspaceReset(ctx, { projectId }, randomUUID());

    const left = await readdir(env.WORKSPACES_DIR);
    for (const d of stale) expect(left).not.toContain(d);
    expect(left).toContain(other);
    expect(await listFiles(workspace(slug))).toEqual(['src/a.ts']);
  });

  it('workspace-reset empties the workspace when there is no version', async () => {
    const { projectId, slug } = await newProject();
    await mkdir(workspace(slug), { recursive: true });
    await writeFile(path.join(workspace(slug), 'extra.txt'), 'stray');

    await handleWorkspaceReset(ctx, { projectId }, randomUUID());

    expect(await readdir(workspace(slug))).toEqual([]);
  });

  it('workspace-reset rejects a bad payload and retries while another writer holds the lease', async () => {
    await expect(handleWorkspaceReset(ctx, { projectId: 'nope' }, randomUUID())).rejects.toThrow();

    const { projectId, slug } = await newProject();
    await version(projectId, { 'src/a.ts': 'a1' });
    await acquireProjectLease(db, { projectId, writer: 'run:other', ttlMs: 60_000 });
    await mkdir(workspace(slug), { recursive: true });
    await writeFile(path.join(workspace(slug), 'extra.txt'), 'stray');

    await expect(handleWorkspaceReset(ctx, { projectId }, randomUUID())).rejects.toThrow(/busy/);
    expect(await readdir(workspace(slug))).toEqual(['extra.txt']);
  });

  it('resets the workspace of a project whose run was orphaned', async () => {
    const { projectId, slug } = await newProject();
    await version(projectId, { 'src/a.ts': 'a1' });
    const [run] = await db
      .insert(runs)
      .values({ projectId, kind: 'edit', status: 'running' })
      .returning();
    await acquireProjectLease(db, { projectId, writer: `run:${run!.id}`, ttlMs: 60_000 });
    await mkdir(path.join(workspace(slug), 'src'), { recursive: true });
    await writeFile(path.join(workspace(slug), 'src/a.ts'), 'half-edited');
    await writeFile(path.join(workspace(slug), 'src/new.ts'), 'stray');

    // failOrphanedRuns fails every running run in the database; rolling back keeps other test files' runs intact.
    await db
      .transaction(async (tx) => {
        await failOrphanedRuns({ ...ctx, db: tx as unknown as Db });
        expect(await listFiles(workspace(slug))).toEqual(['src/a.ts']);
        expect(await readFile(path.join(workspace(slug), 'src/a.ts'), 'utf8')).toBe('a1');
        const [r] = await tx.select().from(runs).where(eq(runs.id, run!.id));
        expect(r!.status).toBe('failed');
        const [state] = await tx
          .select()
          .from(projectState)
          .where(eq(projectState.projectId, projectId));
        expect(state!.writer).toBeNull();
        tx.rollback();
      })
      .catch((err: unknown) => {
        if (!(err instanceof TransactionRollbackError)) throw err;
      });
    await db.update(runs).set({ status: 'failed' }).where(eq(runs.id, run!.id));
  });
});

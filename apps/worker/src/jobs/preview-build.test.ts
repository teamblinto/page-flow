// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
// The build is faked unless TEST_DOCKER_BUILD=1, which runs the real lp-runtime build container
// (TEST_DOCKER_HOST, default npipe on Windows; TEST_LP_RUNTIME_IMAGE, default lp-runtime; the project uses kit 0.0.0-fixture).
import { randomUUID } from 'node:crypto';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createVersion, deployments, projects, user } from '@page-flow/db';
import { env } from '../env.js';
import { handlePreviewBuild } from './preview-build.js';
import type { Ctx } from './run.js';

const real = process.env.TEST_DOCKER_BUILD === '1';

const fake = vi.hoisted(() => ({
  runOneShot:
    vi.fn<
      (opts: { dir: string; cmd: string[] }) => Promise<{ exitCode: number; output: string }>
    >(),
}));

vi.mock('../env.js', () => ({
  env: {
    DOCKER_HOST: process.env.TEST_DOCKER_HOST ?? 'npipe:////./pipe/docker_engine',
    LP_RUNTIME_IMAGE: process.env.TEST_LP_RUNTIME_IMAGE ?? 'lp-runtime',
    KITS_DIR: fileURLToPath(new URL('../kit/test-kits', import.meta.url)),
  },
}));
vi.mock('../sandbox/docker.js', async (importOriginal) =>
  process.env.TEST_DOCKER_BUILD === '1' ? importOriginal() : fake,
);

const url = process.env.TEST_DATABASE_URL;

/** Docker Desktop on Windows mounts host drives under /run/desktop/mnt/host/<drive>/. */
const dockerHostPath = (p: string) =>
  process.platform === 'win32'
    ? p
        .replace(/^([A-Za-z]):\\/, (_, d: string) => `/run/desktop/mnt/host/${d.toLowerCase()}/`)
        .replaceAll('\\', '/')
    : p;

describe.skipIf(!url)('preview build', () => {
  const { db, pool } = createDb(url ?? '');
  const ctx = {
    db,
    boss: { send: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Ctx;
  const userId = randomUUID();
  let base = '';

  const site = (marker: string) => ({
    'package.json': JSON.stringify({
      name: 'site',
      private: true,
      scripts: { build: 'vite build' },
    }),
    'index.html': `<!doctype html>\n<html><body><h1>${marker}</h1></body></html>\n`,
  });

  async function newProject() {
    const slug = `b-${randomUUID().slice(0, 8)}`;
    const [p] = await db
      .insert(projects)
      .values({ slug, name: 'Build', ownerId: userId, kitVersion: '0.0.0-fixture' })
      .returning();
    return { projectId: p!.id, slug };
  }

  const version = (projectId: string, files: Record<string, string>) =>
    createVersion(db, {
      projectId,
      files: new Map(Object.entries(files)),
      source: 'ai_run',
      summary: 's',
      authorId: null,
    });

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'pf-preview-build-'));
    Object.assign(env, {
      WORKSPACES_DIR: path.join(base, 'workspaces'),
      WORKSPACES_HOST_DIR: dockerHostPath(path.join(base, 'workspaces')),
      PREVIEWS_DIR: path.join(base, 'previews'),
      ASSETS_DIR: path.join(base, 'assets'),
    });
    await mkdir(env.WORKSPACES_DIR);
    await mkdir(env.PREVIEWS_DIR);
    await mkdir(env.ASSETS_DIR);
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });

    // Stands in for `vite build`: dist/index.html is whatever index.html the build directory holds.
    fake.runOneShot.mockImplementation(async ({ dir }) => {
      const root = path.join(env.WORKSPACES_DIR, dir);
      await mkdir(path.join(root, 'dist'), { recursive: true });
      await copyFile(path.join(root, 'index.html'), path.join(root, 'dist', 'index.html'));
      return { exitCode: 0, output: '' };
    });
  });

  afterAll(async () => {
    await pool.end();
    await rm(base, { recursive: true, force: true });
  });

  it(
    'builds each version from its own files, in any order, and current points at the highest',
    async () => {
      const { projectId, slug } = await newProject();
      const v1 = await version(projectId, site('version-one'));
      const v2 = await version(projectId, site('version-two'));
      // The live workspace has moved on; neither build may pick it up.
      await mkdir(path.join(env.WORKSPACES_DIR, slug), { recursive: true });
      await writeFile(path.join(env.WORKSPACES_DIR, slug, 'index.html'), '<h1>live-workspace</h1>');

      const [job2, job1] = [randomUUID(), randomUUID()];
      await handlePreviewBuild(ctx, { projectId, versionId: v2.id }, job2);
      await handlePreviewBuild(ctx, { projectId, versionId: v1.id }, job1);

      const built = (n: number) =>
        readFile(path.join(env.PREVIEWS_DIR, slug, String(n), 'index.html'), 'utf8');
      expect(await built(1)).toContain('version-one');
      expect(await built(2)).toContain('version-two');
      expect(await built(1)).not.toContain('live-workspace');
      expect(await readlink(path.join(env.PREVIEWS_DIR, slug, 'current'))).toBe('2');
      expect(await readdir(path.join(env.WORKSPACES_DIR, '.builds', slug))).toEqual([]);

      const rows = await db.select().from(deployments).where(eq(deployments.projectId, projectId));
      expect(rows.map((r) => [r.path, r.status]).sort()).toEqual([
        [`${slug}/1`, 'ready'],
        [`${slug}/2`, 'ready'],
      ]);
      if (!real) {
        expect(fake.runOneShot.mock.calls.map(([o]) => o.dir)).toEqual([
          `.builds/${slug}/2-${job2}`,
          `.builds/${slug}/1-${job1}`,
        ]);
      }
    },
    real ? 300_000 : 5_000,
  );

  it.skipIf(real)(
    'a failed build records the failure, removes the build directory and is not retried',
    async () => {
      const { projectId, slug } = await newProject();
      const v1 = await version(projectId, site('broken'));
      fake.runOneShot.mockResolvedValueOnce({ exitCode: 1, output: 'type error' });

      // Resolving completes the job: a retry would only rebuild the same broken code.
      await handlePreviewBuild(ctx, { projectId, versionId: v1.id }, randomUUID());

      expect(await readdir(path.join(env.WORKSPACES_DIR, '.builds', slug))).toEqual([]);
      await expect(readdir(path.join(env.PREVIEWS_DIR, slug))).rejects.toThrow(/ENOENT/);
      const rows = await db.select().from(deployments).where(eq(deployments.projectId, projectId));
      expect(rows.map((r) => [r.status, r.error])).toEqual([
        ['failed', 'build exited with 1:\ntype error'],
      ]);
    },
  );

  it.skipIf(real)(
    "a second job for the same version does not delete the first job's build directory",
    async () => {
      const { projectId, slug } = await newProject();
      const v1 = await version(projectId, site('same-version'));
      const build = fake.runOneShot.getMockImplementation()!;
      // While job A builds, job B (a retry or a second worker) builds the same version to completion.
      fake.runOneShot.mockImplementationOnce(async (opts) => {
        await handlePreviewBuild(ctx, { projectId, versionId: v1.id }, randomUUID());
        return build(opts);
      });

      await handlePreviewBuild(ctx, { projectId, versionId: v1.id }, randomUUID());

      const built = await readFile(path.join(env.PREVIEWS_DIR, slug, '1', 'index.html'), 'utf8');
      expect(built).toContain('same-version');
      expect(await readdir(path.join(env.WORKSPACES_DIR, '.builds', slug))).toEqual([]);
    },
  );
});

// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database. GitHub is mocked.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  assets,
  createDb,
  createVersion,
  githubRepos,
  projects,
  user,
  versions,
} from '@page-flow/db';
import { GithubError, type GithubClient } from '../github/client.js';
import { commitMessage, handleGithubSync } from './github-sync.js';
import type { Ctx } from './run.js';

vi.mock('../env.js', () => ({ env: {} }));

const url = process.env.TEST_DATABASE_URL;

type Commit = { message: string; tree: string; parents: string[] };

/** An in-memory Git Data API for one repo `acme/<name>` whose `main` starts at an auto_init commit. */
function fakeGit(name: string) {
  const base = `/repos/acme/${name}/git`;
  const blobs = new Map<string, { content: string; encoding: string }>();
  const trees = new Map<string, { path: string; sha: string }[]>();
  const commits = new Map<string, Commit>([
    ['init', { message: 'Initial commit', tree: '', parents: [] }],
  ]);
  const refs = { main: 'init' };
  let n = 0;
  const id = (k: string) => `${k}${++n}`;
  let failOn: ((method: string, path: string) => boolean) | undefined;

  const request = vi.fn(async (method: string, p: string, body?: unknown): Promise<unknown> => {
    if (failOn?.(method, p)) throw new TypeError('fetch failed');
    const b = body as Record<string, unknown>;
    if (method === 'GET' && p === `${base}/ref/heads/main`) return { object: { sha: refs.main } };
    if (method === 'GET' && p.startsWith(`${base}/commits/`))
      return { sha: p.slice(base.length + 9), ...commits.get(p.slice(base.length + 9))! };
    if (method === 'POST' && p === `${base}/blobs`) {
      const sha = id('blob');
      blobs.set(sha, b as { content: string; encoding: string });
      return { sha };
    }
    if (method === 'POST' && p === `${base}/trees`) {
      expect(b.base_tree).toBeUndefined();
      const sha = id('tree');
      trees.set(sha, b.tree as { path: string; sha: string }[]);
      return { sha };
    }
    if (method === 'POST' && p === `${base}/commits`) {
      const sha = id('commit');
      commits.set(sha, b as unknown as Commit);
      return { sha };
    }
    if (method === 'PATCH' && p === `${base}/refs/heads/main`) {
      const next = b.sha as string;
      if (!b.force && !commits.get(next)!.parents.includes(refs.main))
        throw new GithubError(422, 'Update is not a fast forward');
      refs.main = next;
      return {};
    }
    throw new GithubError(404, `unexpected ${method} ${p}`);
  });

  /** The files of a commit as path -> decoded content. */
  const filesOf = (sha: string) =>
    Object.fromEntries(
      trees.get(commits.get(sha)!.tree)!.map((e) => {
        const blob = blobs.get(e.sha)!;
        return [
          e.path,
          blob.encoding === 'base64'
            ? Buffer.from(blob.content, 'base64').toString()
            : blob.content,
        ];
      }),
    );

  return {
    refs,
    commits,
    request,
    filesOf,
    failWhen: (f: typeof failOn) => (failOn = f),
    client: { org: 'acme', request } as unknown as GithubClient,
  };
}

describe.skipIf(!url)('github-sync', () => {
  const { db, pool } = createDb(url ?? '');
  const ctx = {
    db,
    boss: { send: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Ctx;
  const userId = randomUUID();
  let assetsDir: string;

  /** A project with a repo row and three versions: v1 adds files, v2 edits one, v3 removes one. */
  async function project() {
    const slug = `s-${randomUUID().slice(0, 8)}`;
    const [p] = await db
      .insert(projects)
      .values({ slug, name: 'Sync', ownerId: userId, kitVersion: '0.0.0-fixture' })
      .returning();
    const projectId = p!.id;
    await db.insert(githubRepos).values({ projectId, owner: 'acme', name: slug });
    const v = (files: Record<string, string>, removed: string[] = [], summary = 'edit') =>
      createVersion(db, {
        projectId,
        files: new Map(Object.entries(files)),
        removed,
        source: 'ai_run',
        summary,
        authorId: null,
      });
    await v({ 'package.json': '{}', 'src/App.tsx': 'one' }, [], 'Generated page');
    await v({ 'src/App.tsx': 'two' });
    await v({}, ['package.json']);
    return { projectId, slug };
  }
  const rows = (projectId: string) =>
    db
      .select({ number: versions.number, sha: versions.commitSha, id: versions.id })
      .from(versions)
      .where(eq(versions.projectId, projectId))
      .orderBy(asc(versions.number));

  beforeAll(async () => {
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
    assetsDir = await mkdtemp(path.join(tmpdir(), 'gh-sync-'));
  });
  afterAll(async () => {
    await pool.end();
  });

  it('pushes three pending versions as three commits in order', async () => {
    const { projectId, slug } = await project();
    const gh = fakeGit(slug);
    await handleGithubSync(ctx, { projectId }, gh.client, assetsDir);

    const [v1, v2, v3] = await rows(projectId);
    expect(gh.refs.main).toBe(v3!.sha);
    expect(gh.commits.get(v1!.sha!)!.parents).toEqual(['init']);
    expect(gh.commits.get(v2!.sha!)!.parents).toEqual([v1!.sha]);
    expect(gh.commits.get(v3!.sha!)!.parents).toEqual([v2!.sha]);
    expect(gh.commits.get(v1!.sha!)!.message).toBe('Generated page\n\nBuilder-Version: 1');
    expect(gh.commits.get(v3!.sha!)!.message.endsWith('\n\nBuilder-Version: 3')).toBe(true);
    // Each tree is exactly its version's manifest.
    expect(gh.filesOf(v1!.sha!)).toEqual({ 'package.json': '{}', 'src/App.tsx': 'one' });
    expect(gh.filesOf(v2!.sha!)).toEqual({ 'package.json': '{}', 'src/App.tsx': 'two' });
    expect(gh.filesOf(v3!.sha!)).toEqual({ 'src/App.tsx': 'two' });
    const [repo] = await db.select().from(githubRepos).where(eq(githubRepos.projectId, projectId));
    expect(repo!.lastSyncedVersionId).toBe(v3!.id);

    // Nothing pending: a rerun reads nothing from GitHub.
    gh.request.mockClear();
    await handleGithubSync(ctx, { projectId }, gh.client, assetsDir);
    expect(gh.request).not.toHaveBeenCalled();
  });

  it('stops at the first failure and a rerun continues in order', async () => {
    const { projectId, slug } = await project();
    const gh = fakeGit(slug);
    let commitsMade = 0;
    gh.failWhen((m, p) => m === 'POST' && p.endsWith('/git/commits') && ++commitsMade === 2);

    await expect(handleGithubSync(ctx, { projectId }, gh.client, assetsDir)).rejects.toThrow(
      'fetch failed',
    );
    const [v1, v2, v3] = await rows(projectId);
    expect(v1!.sha).toBe(gh.refs.main);
    expect([v2!.sha, v3!.sha]).toEqual([null, null]);

    gh.failWhen(undefined);
    await handleGithubSync(ctx, { projectId }, gh.client, assetsDir);
    const after = await rows(projectId);
    expect(gh.commits.get(after[1]!.sha!)!.parents).toEqual([v1!.sha]);
    expect(gh.commits.get(after[2]!.sha!)!.parents).toEqual([after[1]!.sha]);
    expect(gh.refs.main).toBe(after[2]!.sha);
  });

  it('adopts the head commit when the ref moved but the sha was not stored', async () => {
    const { projectId, slug } = await project();
    const gh = fakeGit(slug);
    await handleGithubSync(ctx, { projectId }, gh.client, assetsDir);
    const [, , v3] = await rows(projectId);
    // Simulate: the v3 push reached GitHub, then storing its sha failed.
    await db.update(versions).set({ commitSha: null }).where(eq(versions.id, v3!.id));
    const before = gh.commits.size;

    await handleGithubSync(ctx, { projectId }, gh.client, assetsDir);
    expect(gh.commits.size).toBe(before);
    expect((await rows(projectId))[2]!.sha).toBe(v3!.sha);
  });

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x7f]);
  const pngSha = createHash('sha256').update(png).digest('hex');
  const pngPath = `public/assets/${pngSha}.png`;

  /** A project whose only version carries one processed asset; `place` decides what is on disk. */
  async function assetProject(place: (dir: string) => Promise<void>) {
    const slug = `a-${randomUUID().slice(0, 8)}`;
    const [p] = await db
      .insert(projects)
      .values({ slug, name: 'Sync assets', ownerId: userId, kitVersion: '0.0.0-fixture' })
      .returning();
    const projectId = p!.id;
    await db.insert(githubRepos).values({ projectId, owner: 'acme', name: slug });
    await db.insert(assets).values({
      projectId,
      hash: 'f'.repeat(64),
      size: png.length,
      mime: 'image/png',
      filename: 'logo.png',
      path: `raw/${projectId}/x.png`,
      status: 'ready',
      processedHash: pngSha,
      processedMime: 'image/png',
    });
    const dir = path.join(assetsDir, 'processed', projectId);
    await mkdir(dir, { recursive: true });
    await place(dir);
    await createVersion(db, {
      projectId,
      files: new Map([['src/App.tsx', 'x']]),
      assets: [pngSha],
      source: 'generate',
      summary: 'v1',
      authorId: null,
    });
    return { projectId, slug };
  }
  const blobsSent = (gh: ReturnType<typeof fakeGit>) =>
    gh.request.mock.calls
      .filter(([m, p]) => m === 'POST' && String(p).endsWith('/blobs'))
      .map(([, , b]) => b as { content: string; encoding: string });

  it('pushes processed assets from ASSETS_DIR/processed/<projectId>/ as exact base64 blobs', async () => {
    const { projectId, slug } = await assetProject((dir) =>
      writeFile(path.join(dir, `${pngSha}.png`), png),
    );
    const gh = fakeGit(slug);
    await handleGithubSync(ctx, { projectId }, gh.client, assetsDir);
    const [s1] = await rows(projectId);
    expect(Object.keys(gh.filesOf(s1!.sha!)).sort()).toEqual([pngPath, 'src/App.tsx'].sort());
    const blob = blobsSent(gh).find((b) => b.encoding === 'base64')!;
    expect(Buffer.from(blob.content, 'base64').equals(png)).toBe(true);
  });

  it('never reads the pre-D20 layout ASSETS_DIR/<projectId>/<name>', async () => {
    const { projectId, slug } = await assetProject(async () => {});
    await mkdir(path.join(assetsDir, projectId), { recursive: true });
    await writeFile(path.join(assetsDir, projectId, `${pngSha}.png`), png);
    const gh = fakeGit(slug);
    await expect(handleGithubSync(ctx, { projectId }, gh.client, assetsDir)).rejects.toThrow(
      `asset ${pngSha}.png is missing`,
    );
    expect((await rows(projectId)).every((r) => r.sha === null)).toBe(true);
  });

  it('refuses a swapped asset file and pushes none of its bytes', async () => {
    const { projectId, slug } = await assetProject((dir) =>
      writeFile(path.join(dir, `${pngSha}.png`), 'SECRET'),
    );
    const gh = fakeGit(slug);
    const err = await handleGithubSync(ctx, { projectId }, gh.client, assetsDir).catch(
      (e: Error) => e,
    );
    expect((err as Error).message).toBe(`asset ${pngSha}.png does not match its manifest hash`);
    expect((await rows(projectId)).every((r) => r.sha === null)).toBe(true);
    expect(blobsSent(gh).some((b) => b.encoding === 'base64')).toBe(false);
    expect(
      gh.request.mock.calls.some(([, , b]) => String(JSON.stringify(b)).includes('U0VDUkVU')),
    ).toBe(false);
  });

  it('refuses a symlinked asset and pushes nothing', async () => {
    const { projectId, slug } = await assetProject(async (dir) => {
      // The link target holds the right bytes: the link itself is refused, not just its content.
      const outside = path.join(assetsDir, `outside-${randomUUID()}.png`);
      await writeFile(outside, png);
      await symlink(outside, path.join(dir, `${pngSha}.png`));
    });
    const gh = fakeGit(slug);
    await expect(handleGithubSync(ctx, { projectId }, gh.client, assetsDir)).rejects.toThrow(
      `asset ${pngSha}.png is not a regular file`,
    );
    expect((await rows(projectId)).every((r) => r.sha === null)).toBe(true);
    expect(blobsSent(gh).some((b) => b.encoding === 'base64')).toBe(false);
  });

  it('fails without storing anything while GitHub is unreachable', async () => {
    const { projectId, slug } = await project();
    const gh = fakeGit(slug);
    gh.failWhen(() => true);
    await expect(handleGithubSync(ctx, { projectId }, gh.client, assetsDir)).rejects.toThrow();
    expect((await rows(projectId)).every((r) => r.sha === null)).toBe(true);
  });

  it('skips when the App is not configured or the repo is not recorded', async () => {
    const gh = fakeGit('x');
    await handleGithubSync(ctx, { projectId: randomUUID() }, undefined, assetsDir);
    await handleGithubSync(ctx, { projectId: randomUUID() }, gh.client, assetsDir);
    expect(gh.request).not.toHaveBeenCalled();
  });

  it('falls back to "Version <n>" without a summary', () => {
    expect(commitMessage(4, null)).toBe('Version 4\n\nBuilder-Version: 4');
  });
});

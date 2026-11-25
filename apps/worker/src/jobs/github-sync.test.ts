// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database. GitHub is mocked.
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createVersion, githubRepos, projects, user, versions } from '@page-flow/db';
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

  it('pushes assets from ASSETS_DIR as base64 blobs', async () => {
    const { projectId, slug } = await project();
    await mkdir(path.join(assetsDir, projectId), { recursive: true });
    await writeFile(path.join(assetsDir, projectId, 'logo.png'), 'PNGDATA');
    // Assets enter the manifest by hash only (asset-process); add one to v1.
    const [v1] = await rows(projectId);
    const [row] = await db.select().from(versions).where(eq(versions.id, v1!.id));
    await db
      .update(versions)
      .set({ manifest: { ...row!.manifest, 'public/assets/logo.png': 'h-logo' } })
      .where(eq(versions.id, v1!.id));

    const gh = fakeGit(slug);
    await handleGithubSync(ctx, { projectId }, gh.client, assetsDir);
    const [s1] = await rows(projectId);
    expect(gh.filesOf(s1!.sha!)['public/assets/logo.png']).toBe('PNGDATA');
  });

  it('refuses a symlinked asset and pushes nothing', async () => {
    const { projectId, slug } = await project();
    await mkdir(path.join(assetsDir, projectId), { recursive: true });
    const secret = path.join(assetsDir, `secret-${projectId}.txt`);
    await writeFile(secret, 'SECRET');
    await symlink(secret, path.join(assetsDir, projectId, 'leak.png'));
    const [v1] = await rows(projectId);
    const [row] = await db.select().from(versions).where(eq(versions.id, v1!.id));
    await db
      .update(versions)
      .set({ manifest: { ...row!.manifest, 'public/assets/leak.png': 'h-leak' } })
      .where(eq(versions.id, v1!.id));

    const gh = fakeGit(slug);
    await expect(handleGithubSync(ctx, { projectId }, gh.client, assetsDir)).rejects.toThrow(
      'asset is not a regular file: leak.png',
    );
    expect((await rows(projectId)).every((r) => r.sha === null)).toBe(true);
    expect(
      gh.request.mock.calls.some(([, , b]) => String(JSON.stringify(b)).includes('U0VDUkVU')),
    ).toBe(false);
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

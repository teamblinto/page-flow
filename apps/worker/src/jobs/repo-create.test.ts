// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database. GitHub is mocked.
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, githubRepos, projects, user } from '@page-flow/db';
import { GithubError, type GithubClient } from '../github/client.js';
import { handleRepoCreate } from './repo-create.js';
import type { Ctx } from './run.js';

vi.mock('../env.js', () => ({ env: {} }));

const url = process.env.TEST_DATABASE_URL;

/** A fake org: POST creates a repo (422 if the name exists), GET reads one. */
function fakeGithub() {
  const repos = new Set<string>();
  const request = vi.fn(async (method: string, path: string, body?: unknown) => {
    const repo = (name: string) => ({ name, owner: { login: 'acme' }, default_branch: 'main' });
    if (method === 'POST' && path === '/orgs/acme/repos') {
      const { name } = body as { name: string };
      if (repos.has(name)) throw new GithubError(422, 'name already exists on this account');
      repos.add(name);
      return repo(name);
    }
    const name = path.replace('/repos/acme/', '');
    if (method === 'GET' && repos.has(name)) return repo(name);
    throw new GithubError(404, 'Not Found');
  });
  return { repos, request, client: { org: 'acme', request } as unknown as GithubClient };
}

describe.skipIf(!url)('repo-create', () => {
  const { db, pool } = createDb(url ?? '');
  const send = vi.fn();
  const ctx = {
    db,
    boss: { send },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Ctx;
  const userId = randomUUID();

  async function newProject() {
    const slug = `r-${randomUUID().slice(0, 8)}`;
    const [p] = await db
      .insert(projects)
      .values({ slug, name: 'Repo', ownerId: userId, kitVersion: '0.0.0-fixture' })
      .returning();
    return { projectId: p!.id, slug };
  }
  const rows = (projectId: string) =>
    db.select().from(githubRepos).where(eq(githubRepos.projectId, projectId));

  beforeAll(async () => {
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
  });
  beforeEach(() => send.mockReset());
  afterAll(async () => {
    await pool.end();
  });

  it('creates a private repo, records it and queues github-sync', async () => {
    const gh = fakeGithub();
    const { projectId, slug } = await newProject();
    await handleRepoCreate(ctx, { projectId }, gh.client);

    expect(gh.request).toHaveBeenCalledWith('POST', '/orgs/acme/repos', {
      name: slug,
      private: true,
      auto_init: true,
    });
    expect(await rows(projectId)).toMatchObject([
      { owner: 'acme', name: slug, defaultBranch: 'main', outOfSync: false },
    ]);
    expect(send).toHaveBeenCalledWith('github-sync', { projectId }, { singletonKey: projectId });
  });

  it('is a no-op when the repo row exists', async () => {
    const gh = fakeGithub();
    const { projectId } = await newProject();
    await handleRepoCreate(ctx, { projectId }, gh.client);
    gh.request.mockClear();
    await handleRepoCreate(ctx, { projectId }, gh.client);
    expect(gh.request).not.toHaveBeenCalled();
    expect(await rows(projectId)).toHaveLength(1);
  });

  it('adopts the repo on a retry after it was created but not recorded', async () => {
    const gh = fakeGithub();
    const { projectId, slug } = await newProject();
    gh.repos.add(slug); // the first attempt created it on GitHub, then failed before the insert

    await handleRepoCreate(ctx, { projectId }, gh.client);

    expect(gh.repos.size).toBe(1);
    expect(gh.request).toHaveBeenLastCalledWith('GET', `/repos/acme/${slug}`);
    expect(await rows(projectId)).toMatchObject([{ owner: 'acme', name: slug }]);
  });

  it('fails without recording anything while GitHub is unreachable, then succeeds on retry', async () => {
    const gh = fakeGithub();
    const { projectId } = await newProject();
    gh.request.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(handleRepoCreate(ctx, { projectId }, gh.client)).rejects.toThrow('fetch failed');
    expect(await rows(projectId)).toHaveLength(0);

    await handleRepoCreate(ctx, { projectId }, gh.client);
    expect(await rows(projectId)).toHaveLength(1);
  });

  it('skips when the App is not configured or the project is gone', async () => {
    await handleRepoCreate(ctx, { projectId: randomUUID() }, undefined);
    const gh = fakeGithub();
    await handleRepoCreate(ctx, { projectId: randomUUID() }, gh.client);
    expect(gh.request).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

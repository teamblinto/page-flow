// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database. GitHub is mocked.
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, githubRepos, projects, user } from '@page-flow/db';
import { GithubError, type GithubClient } from '../github/client.js';
import { handleRepoCreate, repoMarker } from './repo-create.js';
import type { Ctx } from './run.js';

vi.mock('../env.js', () => ({ env: {} }));

const url = process.env.TEST_DATABASE_URL;

type FakeRepo = { private: boolean; description: string | null };

/** A fake org: POST creates a repo (422 "already exists" if the name is taken), GET reads one. */
function fakeGithub() {
  const repos = new Map<string, FakeRepo>();
  const repo = (name: string) => ({
    name,
    owner: { login: 'acme' },
    default_branch: 'main',
    ...repos.get(name)!,
  });
  const request = vi.fn(async (method: string, path: string, body?: unknown) => {
    if (method === 'POST' && path === '/orgs/acme/repos') {
      const b = body as { name: string; private: boolean; description: string };
      if (repos.has(b.name))
        throw new GithubError(
          422,
          'GitHub POST /orgs/acme/repos -> 422 Repository creation failed. name already exists on this account',
        );
      repos.set(b.name, { private: b.private, description: b.description });
      return repo(b.name);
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
      description: repoMarker(projectId),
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
    // The first attempt created it on GitHub, then failed before the insert.
    gh.repos.set(slug, { private: true, description: repoMarker(projectId) });

    await handleRepoCreate(ctx, { projectId }, gh.client);

    expect(gh.repos.size).toBe(1);
    expect(gh.request).toHaveBeenLastCalledWith('GET', `/repos/acme/${slug}`);
    expect(await rows(projectId)).toMatchObject([{ owner: 'acme', name: slug }]);
  });

  it.each([
    ['a foreign repo', { private: true, description: 'the builder itself' }],
    ["another project's repo", { private: true, description: repoMarker(randomUUID()) }],
    ['a public repo with our marker', { private: false, description: null }],
  ])('refuses to adopt %s with the same name', async (_label, existing) => {
    const gh = fakeGithub();
    const { projectId, slug } = await newProject();
    gh.repos.set(slug, { ...existing, description: existing.description ?? repoMarker(projectId) });

    const err = await handleRepoCreate(ctx, { projectId }, gh.client).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      `repo-create: acme/${slug} exists and was not created for this project`,
    );
    expect(await rows(projectId)).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('rethrows a 422 that is not "already exists"', async () => {
    const gh = fakeGithub();
    const { projectId } = await newProject();
    gh.request.mockRejectedValueOnce(new GithubError(422, 'GitHub POST -> 422 Validation Failed'));
    await expect(handleRepoCreate(ctx, { projectId }, gh.client)).rejects.toThrow(
      'Validation Failed',
    );
    expect(gh.request).toHaveBeenCalledTimes(1);
  });

  it('fails clearly when another project already holds owner/name', async () => {
    const gh = fakeGithub();
    const { projectId, slug } = await newProject();
    const other = await newProject();
    await db.insert(githubRepos).values({ projectId: other.projectId, owner: 'acme', name: slug });

    await expect(handleRepoCreate(ctx, { projectId }, gh.client)).rejects.toThrow(
      `repo-create: acme/${slug} is already linked to another project`,
    );
    expect(await rows(projectId)).toHaveLength(0);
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

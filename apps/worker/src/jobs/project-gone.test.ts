// P10.5(c): every job whose payload names a project loads it first and exits cleanly when it is gone.
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GithubClient } from '../github/client.js';
import type { Ctx } from './run.js';

const docker = vi.hoisted(() => ({
  startDevContainer: vi.fn(),
  runOneShot: vi.fn(),
}));
vi.mock('../env.js', () => ({
  env: { WORKSPACES_DIR: '/nonexistent', ASSETS_DIR: '/nonexistent' },
}));
vi.mock('../sandbox/docker.js', () => docker);
vi.mock('../agent/intake.js', () => ({ runIntake: vi.fn() }));

const { handleSandboxStart } = await import('./sandbox-start.js');
const { handlePreviewBuild } = await import('./preview-build.js');
const { handleGithubSync } = await import('./github-sync.js');
const { handleRepoCreate } = await import('./repo-create.js');
const { handleWorkspaceReset } = await import('./workspace-reset.js');
const { handleAssetProcess } = await import('./asset-process.js');

let queries = 0;
/** A DB with no projects: the first lookup finds nothing, and any later call is a bug. */
const ctx = () => {
  queries = 0;
  const select = vi.fn(() => {
    if (queries++ > 0) throw new Error('job kept querying after the project was gone');
    return { from: () => ({ where: async () => [] }) };
  });
  const forbidden = () => {
    throw new Error('job wrote to the DB for a missing project');
  };
  return {
    db: { select, insert: forbidden, update: forbidden, delete: forbidden, transaction: forbidden },
    boss: { send: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Ctx;
};
const github = () => {
  const request = vi.fn();
  return { client: { org: 'acme', request } as unknown as GithubClient, request };
};

describe('jobs exit cleanly when their project is gone', () => {
  beforeEach(() => vi.clearAllMocks());
  const projectId = randomUUID();

  it('sandbox-start starts no container', async () => {
    const c = ctx();
    await expect(handleSandboxStart(c, { projectId })).resolves.toBeUndefined();
    expect(docker.startDevContainer).not.toHaveBeenCalled();
    expect(c.log.warn).toHaveBeenCalled();
  });

  it('preview-build builds nothing', async () => {
    const c = ctx();
    await expect(
      handlePreviewBuild(c, { projectId, versionId: randomUUID() }, randomUUID()),
    ).resolves.toBeUndefined();
    expect(docker.runOneShot).not.toHaveBeenCalled();
  });

  it('github-sync calls no GitHub API', async () => {
    const gh = github();
    await expect(
      handleGithubSync(ctx(), { projectId }, gh.client, '/nonexistent'),
    ).resolves.toBeUndefined();
    expect(gh.request).not.toHaveBeenCalled();
  });

  it('repo-create creates no repo', async () => {
    const gh = github();
    await expect(handleRepoCreate(ctx(), { projectId }, gh.client)).resolves.toBeUndefined();
    expect(gh.request).not.toHaveBeenCalled();
  });

  it('workspace-reset touches no workspace', async () => {
    const c = ctx();
    await expect(handleWorkspaceReset(c, { projectId }, randomUUID())).resolves.toBeUndefined();
    expect(queries).toBe(1);
  });

  it('asset-process runs no container', async () => {
    const c = ctx();
    await expect(
      handleAssetProcess(c, { projectId, assetId: randomUUID() }),
    ).resolves.toBeUndefined();
    expect(docker.runOneShot).not.toHaveBeenCalled();
    expect(queries).toBe(1);
  });

  it('a malformed projectId is dropped without a query', async () => {
    const c = ctx();
    await expect(handleSandboxStart(c, { projectId: "x' OR 1=1" })).resolves.toBeUndefined();
    expect(queries).toBe(0);
  });
});

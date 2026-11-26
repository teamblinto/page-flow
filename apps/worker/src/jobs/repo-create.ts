import { eq } from 'drizzle-orm';
import { githubRepos, projects } from '@page-flow/db';
import { JOBS, type JobPayloads } from '@page-flow/shared';
import { env } from '../env.js';
import { GithubError, githubFromEnv, type GithubClient } from '../github/client.js';
import { loadProject } from './project.js';
import type { Ctx } from './run.js';

type Repo = {
  name: string;
  owner: { login: string };
  default_branch: string;
  private: boolean;
  description: string | null;
};

/** Written into the repo description at create; proves on a retry that the repo is this project's. */
export const repoMarker = (projectId: string) => `page-flow project ${projectId}`;

/**
 * Creates the project's private repo `<GITHUB_ORG>/<slug>` and records it in `github_repos`.
 * Idempotent: a recorded repo is a no-op, and a repo this job already created for the project (a
 * retry after the insert failed: private, description = `repoMarker`) is adopted, not made twice.
 */
export async function handleRepoCreate(
  ctx: Ctx,
  { projectId }: JobPayloads['repo-create'],
  github: GithubClient | undefined = githubFromEnv(env),
): Promise<void> {
  if (!github) {
    ctx.log.info({ projectId }, 'repo-create skipped: GitHub App not configured');
    return;
  }
  if (!(await loadProject(ctx, 'repo-create', projectId))) return;
  const [project] = await ctx.db
    .select({ slug: projects.slug, repo: githubRepos.name })
    .from(projects)
    .leftJoin(githubRepos, eq(githubRepos.projectId, projects.id))
    .where(eq(projects.id, projectId));
  if (!project) {
    ctx.log.info({ projectId }, 'repo-create skipped: project not found');
    return;
  }
  if (project.repo) return;

  const full = `${github.org}/${project.slug}`;
  const marker = repoMarker(projectId);
  let repo: Repo;
  try {
    // D3: the template lives in infra/project-template/ and reaches GitHub as v1 through
    // github-sync; auto_init gives the repo a first commit so the Git Data API can build on it.
    repo = await github.request<Repo>('POST', `/orgs/${github.org}/repos`, {
      name: project.slug,
      description: marker,
      private: true,
      auto_init: true,
    });
  } catch (err) {
    if (!(err instanceof GithubError && err.status === 422 && /already exists/i.test(err.message)))
      throw err;
    // Only a repo this job made for this project (a retry after the insert failed) is adopted;
    // a user-chosen slug must never link a foreign or public repo.
    repo = await github.request<Repo>('GET', `/repos/${full}`);
    if (!repo.private || repo.description !== marker)
      throw new Error(`repo-create: ${full} exists and was not created for this project`);
  }

  await ctx.db
    .insert(githubRepos)
    .values({
      projectId,
      owner: repo.owner.login,
      name: repo.name,
      defaultBranch: repo.default_branch,
    })
    .onConflictDoNothing({ target: githubRepos.projectId })
    .catch((err: unknown) => {
      // The only other unique key is (owner, name): another project already holds this repo.
      if ((err as { cause?: { code?: string } }).cause?.code === '23505')
        throw new Error(`repo-create: ${full} is already linked to another project`);
      throw err;
    });
  // Versions made before the repo existed (e.g. generate) are pushed now.
  await ctx.boss.send(JOBS.githubSync, { projectId }, { singletonKey: projectId });
  ctx.log.info({ projectId, repo: `${repo.owner.login}/${repo.name}` }, 'repo created');
}

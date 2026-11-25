import { eq } from 'drizzle-orm';
import { githubRepos, projects } from '@page-flow/db';
import { JOBS, type JobPayloads } from '@page-flow/shared';
import { env } from '../env.js';
import { GithubError, githubFromEnv, type GithubClient } from '../github/client.js';
import type { Ctx } from './run.js';

type Repo = { name: string; owner: { login: string }; default_branch: string };

/**
 * Creates the project's private repo `<GITHUB_ORG>/<slug>` and records it in `github_repos`.
 * Idempotent: a recorded repo is a no-op, and a repo that already exists on GitHub (a retry after
 * the insert failed) is adopted instead of created twice.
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

  let repo: Repo;
  try {
    // D3: the template lives in infra/project-template/ and reaches GitHub as v1 through
    // github-sync; auto_init gives the repo a first commit so the Git Data API can build on it.
    repo = await github.request<Repo>('POST', `/orgs/${github.org}/repos`, {
      name: project.slug,
      private: true,
      auto_init: true,
    });
  } catch (err) {
    if (!(err instanceof GithubError && err.status === 422)) throw err;
    // shortcut: a 422 is taken as "name already exists" and the repo is adopted; slugs are unique
    // and the org is the App's own, revisit if the org ever holds repos not made by this job.
    repo = await github.request<Repo>('GET', `/repos/${github.org}/${project.slug}`);
  }

  await ctx.db
    .insert(githubRepos)
    .values({
      projectId,
      owner: repo.owner.login,
      name: repo.name,
      defaultBranch: repo.default_branch,
    })
    .onConflictDoNothing({ target: githubRepos.projectId });
  // Versions made before the repo existed (e.g. generate) are pushed now.
  await ctx.boss.send(JOBS.githubSync, { projectId }, { singletonKey: projectId });
  ctx.log.info({ projectId, repo: `${repo.owner.login}/${repo.name}` }, 'repo created');
}

import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { githubRepos, readVersionFiles, versions } from '@page-flow/db';
import type { JobPayloads } from '@page-flow/shared';
import { env } from '../env.js';
import { githubFromEnv, type GithubClient } from '../github/client.js';
import type { Ctx } from './run.js';

const ASSETS_PREFIX = 'public/assets/';
const TRAILER = /\n\nBuilder-Version: (\d+)$/;

export const commitMessage = (n: number, summary: string | null) =>
  `${summary?.trim() || `Version ${n}`}\n\nBuilder-Version: ${n}`;

/**
 * Pushes every version without `commit_sha`, in `number` order, as one commit each on the repo's
 * default branch (Git Data API: blobs, a tree that is exactly the version's manifest, a commit
 * whose parent is the branch head, a fast-forward ref update). Stores `commit_sha` after each
 * push and throws on the first failure, so pg-boss retries and the next attempt resumes in order.
 */
export async function handleGithubSync(
  ctx: Ctx,
  { projectId }: JobPayloads['github-sync'],
  github: GithubClient | undefined = githubFromEnv(env),
  assetsDir: string = env.ASSETS_DIR,
): Promise<void> {
  if (!github) {
    ctx.log.info({ projectId }, 'github-sync skipped: GitHub App not configured');
    return;
  }
  const [repo] = await ctx.db
    .select()
    .from(githubRepos)
    .where(eq(githubRepos.projectId, projectId));
  // repo-create enqueues github-sync once the repo exists.
  if (!repo) return;

  const pending = await ctx.db
    .select({
      id: versions.id,
      number: versions.number,
      summary: versions.summary,
      manifest: versions.manifest,
    })
    .from(versions)
    .where(and(eq(versions.projectId, projectId), isNull(versions.commitSha)))
    .orderBy(asc(versions.number));
  if (!pending.length) return;

  const git = `/repos/${repo.owner}/${repo.name}/git`;
  const branch = `heads/${repo.defaultBranch}`;
  const ref = await github.request<{ object: { sha: string } }>('GET', `${git}/ref/${branch}`);
  let head = ref.object.sha;

  const store = async (versionId: string, sha: string) => {
    await ctx.db.update(versions).set({ commitSha: sha }).where(eq(versions.id, versionId));
    await ctx.db
      .update(githubRepos)
      .set({ lastSyncedVersionId: versionId })
      .where(eq(githubRepos.projectId, projectId));
  };

  // A previous attempt may have moved the ref and then failed to store the sha: adopt, don't re-push.
  const headCommit = await github.request<{ message: string }>('GET', `${git}/commits/${head}`);
  if (Number(TRAILER.exec(headCommit.message)?.[1]) === pending[0]!.number) {
    await store(pending[0]!.id, head);
    pending.shift();
  }

  const blobs = new Map<string, string>(); // manifest hash -> blob sha, shared across versions
  const blob = async (hash: string, load: () => Promise<{ content: string; encoding: string }>) => {
    let sha = blobs.get(hash);
    if (!sha) {
      sha = (await github.request<{ sha: string }>('POST', `${git}/blobs`, await load())).sha;
      blobs.set(hash, sha);
    }
    return sha;
  };

  for (const v of pending) {
    // From the version store, never the live workspace.
    const { files, assets } = await readVersionFiles(ctx.db, { projectId, versionId: v.id });
    const tree = [];
    for (const [p, content] of files) {
      const sha = await blob(v.manifest[p]!, async () => ({ content, encoding: 'utf-8' }));
      tree.push({ path: p, mode: '100644', type: 'blob', sha });
    }
    for (const p of assets) {
      // Same layout as materialize: ${ASSETS_DIR}/<projectId>/<name>.
      const name = p.slice(ASSETS_PREFIX.length);
      if (!name || name === '..' || /[/\\]/.test(name)) throw new Error(`bad asset path: ${p}`);
      const file = path.join(assetsDir, projectId, name);
      const sha = await blob(v.manifest[p]!, async () => {
        // As in materialize: a symlink could leak a file outside the project's assets.
        if (!(await lstat(file)).isFile()) throw new Error(`asset is not a regular file: ${name}`);
        return { content: (await readFile(file)).toString('base64'), encoding: 'base64' };
      });
      tree.push({ path: p, mode: '100644', type: 'blob', sha });
    }
    // No base_tree: the commit's tree is exactly this version's manifest.
    const t = await github.request<{ sha: string }>('POST', `${git}/trees`, { tree });
    const commit = await github.request<{ sha: string }>('POST', `${git}/commits`, {
      message: commitMessage(v.number, v.summary),
      tree: t.sha,
      parents: [head],
    });
    await github.request('PATCH', `${git}/refs/${branch}`, { sha: commit.sha, force: false });
    await store(v.id, commit.sha);
    head = commit.sha;
    ctx.log.info({ projectId, version: v.number, commit: commit.sha }, 'version pushed');
  }
}

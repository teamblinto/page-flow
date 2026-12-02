import { randomBytes } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, readlink, rename, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { deployments, projects, versions } from '@page-flow/db';
import { SLUG_REGEX, type JobPayloads } from '@page-flow/shared';
import { env } from '../env.js';
import { runOneShot } from '../sandbox/docker.js';
import { materializeVersion } from '../workspace/materialize.js';
import { loadProject } from './project.js';
import type { Ctx } from './run.js';

const BUILD_MEMORY = 1200 * 1024 ** 2;
const BUILD_TIMEOUT_MS = 5 * 60_000;

async function swapCurrentLinkIfNewer(projectDir: string, number: number): Promise<void> {
  const current = path.join(projectDir, 'current');
  if (number <= Number(await readlink(current).catch(() => '0'))) return;
  const tmpLink = current + tmpSuffix();
  await symlink(String(number), tmpLink);
  await rename(tmpLink, current);
}

async function copyRegularFiles(src: string, dest: string): Promise<void> {
  await mkdir(dest, { recursive: true });
  for (const e of await readdir(src, { withFileTypes: true })) {
    if (e.isDirectory()) await copyRegularFiles(path.join(src, e.name), path.join(dest, e.name));
    else if (e.isFile()) await copyFile(path.join(src, e.name), path.join(dest, e.name));
  }
}

const tmpSuffix = () => `.tmp-${randomBytes(4).toString('hex')}`;

export async function handlePreviewBuild(
  ctx: Ctx,
  { projectId, versionId }: JobPayloads['preview-build'],
  jobId: string,
): Promise<void> {
  if (!(await loadProject(ctx, 'preview-build', projectId))) return;
  const [row] = await ctx.db
    .select({ slug: projects.slug, kitVersion: projects.kitVersion, number: versions.number })
    .from(versions)
    .innerJoin(projects, eq(versions.projectId, projects.id))
    .where(and(eq(versions.id, versionId), eq(versions.projectId, projectId)));
  if (!row) throw new Error(`version ${versionId} not found in project ${projectId}`);
  const { slug, kitVersion, number } = row;
  if (!SLUG_REGEX.test(slug)) throw new Error(`invalid slug: ${slug}`);
  const rel = `${slug}/${number}`;

  // Built from the version itself, never the live workspace, so a later edit cannot leak into this number.
  // One directory per job: a retry or a second worker must not delete another build's directory mid-build.
  const buildRel = path.posix.join('.builds', slug, `${number}-${jobId}`);
  const buildDir = path.join(env.WORKSPACES_DIR, buildRel);
  const projectDir = path.join(env.PREVIEWS_DIR, slug);
  try {
    await materializeVersion(ctx, { projectId, slug, versionId, targetDir: buildDir });
    const { exitCode, output } = await runOneShot({
      projectId,
      slug,
      kitVersion,
      dir: buildRel,
      cmd: ['pnpm', 'build'],
      memoryBytes: BUILD_MEMORY,
      timeoutMs: BUILD_TIMEOUT_MS,
    });
    if (exitCode !== 0) {
      const error = `build exited with ${exitCode}:\n${output.slice(-4000)}`;
      await ctx.db
        .insert(deployments)
        .values({ projectId, versionId, path: rel, status: 'failed', error });
      // A retry would rebuild the same code; only infrastructure errors throw and so retry.
      ctx.log.warn({ projectId, slug, number, exitCode }, 'preview build failed');
      return;
    }

    const target = path.join(projectDir, String(number));
    const staging = target + tmpSuffix();
    const dist = path.join(buildDir, 'dist');
    // A symlinked dist could point at the worker's own files (e.g. /proc/self) and publish them.
    if (!(await lstat(dist)).isDirectory()) throw new Error('dist is not a plain directory');
    await copyRegularFiles(dist, staging);
    await rm(target, { recursive: true, force: true });
    await rename(staging, target);
  } finally {
    await rm(buildDir, { recursive: true, force: true });
  }

  await swapCurrentLinkIfNewer(projectDir, number);

  await ctx.db
    .insert(deployments)
    .values({ projectId, versionId, path: rel, status: 'ready', finishedAt: new Date() });
  ctx.log.info({ projectId, slug, number }, 'preview published');
}

import { randomBytes } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, readlink, rename, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { deployments, projects, versions } from '@page-flow/db';
import type { JobPayloads } from '@page-flow/shared';
import { env } from '../env.js';
import { runOneShot } from '../sandbox/docker.js';
import type { Ctx } from './run.js';

const BUILD_MEMORY = 1200 * 1024 ** 2;
const BUILD_TIMEOUT_MS = 5 * 60_000;

async function swapCurrentLinkIfNewer(projectDir: string, number: number): Promise<void> {
  const current = path.join(projectDir, 'current');
  if (number < Number(await readlink(current).catch(() => '0'))) return;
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
): Promise<void> {
  const [row] = await ctx.db
    .select({ slug: projects.slug, number: versions.number })
    .from(versions)
    .innerJoin(projects, eq(versions.projectId, projects.id))
    .where(and(eq(versions.id, versionId), eq(versions.projectId, projectId)));
  if (!row) throw new Error(`version ${versionId} not found in project ${projectId}`);
  const { slug, number } = row;

  // shortcut: builds the workspace as it is now, not version files materialised from file_contents;
  // a later edit landing first would be built under this number. Upgrade when materialisation exists.
  const { exitCode, output } = await runOneShot({
    projectId,
    slug,
    cmd: ['pnpm', 'build'],
    memoryBytes: BUILD_MEMORY,
    timeoutMs: BUILD_TIMEOUT_MS,
  });
  const rel = `${slug}/${number}`;
  if (exitCode !== 0) {
    const error = `build exited with ${exitCode}:\n${output.slice(-4000)}`;
    await ctx.db
      .insert(deployments)
      .values({ projectId, versionId, path: rel, status: 'failed', error });
    throw new Error(error);
  }

  const projectDir = path.join(env.PREVIEWS_DIR, slug);
  const target = path.join(projectDir, String(number));
  const staging = target + tmpSuffix();
  const dist = path.join(env.WORKSPACES_DIR, slug, 'dist');
  // A symlinked dist could point at the worker's own files (e.g. /proc/self) and publish them.
  if (!(await lstat(dist)).isDirectory()) throw new Error('dist is not a plain directory');
  await copyRegularFiles(dist, staging);
  await rm(target, { recursive: true, force: true });
  await rename(staging, target);

  await swapCurrentLinkIfNewer(projectDir, number);

  await ctx.db
    .insert(deployments)
    .values({ projectId, versionId, path: rel, status: 'ready', finishedAt: new Date() });
  ctx.log.info({ projectId, slug, number }, 'preview published');
}

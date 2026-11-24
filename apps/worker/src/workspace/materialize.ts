import { randomUUID } from 'node:crypto';
import {
  constants,
  copyFile,
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { projectState, readVersionFiles, type Db } from '@page-flow/db';
import { SLUG_REGEX } from '@page-flow/shared';
import { normaliseRelPath } from '../agent/tools.js';
import { env } from '../env.js';

const ASSETS_PREFIX = 'public/assets/';

type WorkspaceCtx = { db: Db };

/** Manifest paths are stored canonical, so anything normalisation would change (`..`, `./`, `\`, `//`) is rejected. */
function canonical(p: string): string {
  if (normaliseRelPath(p) !== p) throw new Error(`manifest path is not canonical: ${p}`);
  return p;
}

function assetName(p: string): string {
  const name = canonical(p).slice(ASSETS_PREFIX.length);
  if (!p.startsWith(ASSETS_PREFIX) || !name || name.includes('/')) {
    throw new Error(`asset path must be ${ASSETS_PREFIX}<file>: ${p}`);
  }
  return name;
}

const STAGING_SUFFIX = /^[0-9a-f-]{36}\.(new|old)$/;

/** Removes `.<name>.<uuid>.new|old` siblings that a crash mid-swap left behind. */
async function removeStaleStaging(targetDir: string) {
  const parent = path.dirname(targetDir);
  const prefix = `.${path.basename(targetDir)}.`;
  const entries = await readdir(parent).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  for (const e of entries) {
    if (e.startsWith(prefix) && STAGING_SUFFIX.test(e.slice(prefix.length))) {
      await rm(path.join(parent, e), { recursive: true, force: true });
    }
  }
}

/** Builds the tree in a hidden sibling directory, then swaps it into `targetDir`. Assets come from `assetsDir`. */
async function replaceDir(
  targetDir: string,
  files: Map<string, string>,
  assets: string[],
  assetsDir: string,
) {
  for (const p of files.keys()) canonical(p);
  const names = assets.map(assetName);

  await removeStaleStaging(targetDir);
  const tag = path.join(path.dirname(targetDir), `.${path.basename(targetDir)}.${randomUUID()}`);
  const tmp = `${tag}.new`;
  const old = `${tag}.old`;
  await mkdir(tmp, { recursive: true });
  try {
    for (const [rel, content] of files) {
      const abs = path.join(tmp, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, content, { flag: 'wx' });
    }
    if (names.length) await mkdir(path.join(tmp, ASSETS_PREFIX), { recursive: true });
    for (const name of names) {
      const src = path.join(assetsDir, name);
      if (!(await lstat(src)).isFile()) throw new Error(`asset is not a regular file: ${name}`);
      await copyFile(src, path.join(tmp, ASSETS_PREFIX, name), constants.COPYFILE_EXCL);
    }

    // Swap entries, not the directory: dev containers bind-mount it, and a replaced directory would vanish from under them.
    await mkdir(targetDir, { recursive: true });
    await mkdir(old);
    for (const e of await readdir(targetDir)) {
      await rename(path.join(targetDir, e), path.join(old, e));
    }
    for (const e of await readdir(tmp)) await rename(path.join(tmp, e), path.join(targetDir, e));
  } finally {
    await rm(tmp, { recursive: true, force: true });
    await rm(old, { recursive: true, force: true });
  }
}

export async function materializeVersion(
  ctx: WorkspaceCtx,
  opts: { projectId: string; slug: string; versionId: string; targetDir: string },
): Promise<void> {
  const { files, assets } = await readVersionFiles(ctx.db, opts);
  // Same layout as the upload route: ${ASSETS_DIR}/<projectId>/<hash>.<ext>.
  await replaceDir(opts.targetDir, files, assets, path.join(env.ASSETS_DIR, opts.projectId));
}

/** Rewrites `${WORKSPACES_DIR}/<slug>/` from project_state.base_version_id, or empties it. Caller holds the lease. */
export async function resetWorkspace(
  ctx: WorkspaceCtx,
  { projectId, slug }: { projectId: string; slug: string },
): Promise<void> {
  if (!SLUG_REGEX.test(slug)) throw new Error(`invalid slug: ${slug}`);
  const targetDir = path.join(env.WORKSPACES_DIR, slug);
  const [state] = await ctx.db
    .select({ versionId: projectState.baseVersionId })
    .from(projectState)
    .where(eq(projectState.projectId, projectId));
  if (state?.versionId) {
    await materializeVersion(ctx, { projectId, slug, versionId: state.versionId, targetDir });
  } else {
    await replaceDir(targetDir, new Map(), [], '');
  }
}

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { projectState, readVersionFiles, versions, type Db } from '@page-flow/db';
import { ASSETS_MANIFEST_PREFIX as ASSETS_PREFIX, SLUG_REGEX } from '@page-flow/shared';
import { normaliseRelPath } from '../agent/tools.js';
import { env } from '../env.js';
import { readManifestAsset } from './assets.js';

type WorkspaceCtx = { db: Db };

/** Manifest paths are stored canonical, so anything normalisation would change (`..`, `./`, `\`, `//`) is rejected. */
function canonical(p: string): string {
  if (normaliseRelPath(p) !== p) throw new Error(`manifest path is not canonical: ${p}`);
  return p;
}

type AssetSource = { projectId: string; manifest: Record<string, string> };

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

/**
 * Builds the tree in a hidden sibling directory, then swaps it into `targetDir`. Asset bytes come
 * from `${ASSETS_DIR}/processed/<projectId>/`, re-verified against the manifest before the swap.
 */
async function replaceDir(
  targetDir: string,
  files: Map<string, string>,
  assets: string[],
  source: AssetSource | null,
) {
  for (const p of files.keys()) canonical(p);
  for (const p of assets) canonical(p);
  if (assets.length && !source) throw new Error('assets need a source');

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
    if (assets.length) await mkdir(path.join(tmp, ASSETS_PREFIX), { recursive: true });
    for (const p of assets) {
      const bytes = await readManifestAsset({
        assetsDir: env.ASSETS_DIR,
        projectId: source!.projectId,
        manifestPath: p,
        hash: source!.manifest[p]!,
      });
      await writeFile(path.join(tmp, p), bytes, { flag: 'wx' });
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
  const manifest = assets.length
    ? (
        await ctx.db
          .select({ manifest: versions.manifest })
          .from(versions)
          .where(and(eq(versions.id, opts.versionId), eq(versions.projectId, opts.projectId)))
      )[0]!.manifest
    : {};
  await replaceDir(opts.targetDir, files, assets, { projectId: opts.projectId, manifest });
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
    await replaceDir(targetDir, new Map(), [], null);
  }
}

import { createHash } from 'node:crypto';
import { constants, lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { assets } from '@page-flow/db';
import { PROCESSED_IMAGE_EXT, SHA256_HEX_RE } from '@page-flow/shared';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { HttpError, route } from './api';
import { getDb } from './db';
import { env } from './env';

/** Short, private: the bytes never change for a hash, but access to the project can be withdrawn. */
export const ASSET_CONTENT_CACHE = 'private, max-age=300';

/**
 * Bytes of `${assetsDir}/processed/<projectId>/<hash>.<ext>`, or null when the file is missing, is not a regular
 * file, or does not hash to `hash`. Every `process` container of the project can write that folder, so its
 * contents are not trusted: the same checks as the worker's `readManifestAsset` (lstat, O_NOFOLLOW, same inode,
 * sha256). The path is built only from DB values the caller has already checked.
 */
export async function readProcessedImage(opts: {
  assetsDir: string;
  projectId: string;
  hash: string;
  ext: string;
}): Promise<Buffer | null> {
  const file = path.join(
    /*turbopackIgnore: true*/ opts.assetsDir,
    'processed',
    opts.projectId,
    `${opts.hash}.${opts.ext}`,
  );
  const gone = (err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' || err.code === 'ELOOP' || err.code === 'ENOTDIR') return null;
    throw err;
  };
  const before = await lstat(file).catch(gone);
  if (!before?.isFile()) return null;
  // O_NOFOLLOW plus the inode check close the gap between lstat and open.
  const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(gone);
  if (!fh) return null;
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.ino !== before.ino || st.dev !== before.dev) return null;
    const bytes = await fh.readFile();
    return createHash('sha256').update(bytes).digest('hex') === opts.hash ? bytes : null;
  } finally {
    await fh.close();
  }
}

// Lives here, not in route.ts, so tests can import it without the `@/` alias.
/**
 * `GET /api/projects/:id/assets/:assetId/content`: the processed bytes of a `ready` image of this project (D29e,
 * the Figma thumbnail). Anything else, including another project's asset and a file that fails the checks, is 404.
 */
export const getAssetContent = route({ minRole: 'viewer' }, async ({ params }) => {
  const projectId = params.id!;
  const assetId = z.uuid().safeParse(params.assetId);
  if (!assetId.success) throw new HttpError(404, 'not_found');
  const [row] = await getDb()
    .select({ hash: assets.processedHash, mime: assets.processedMime })
    .from(assets)
    .where(
      and(eq(assets.id, assetId.data), eq(assets.projectId, projectId), eq(assets.status, 'ready')),
    );
  const mime = row?.mime;
  if (
    !row?.hash ||
    !SHA256_HEX_RE.test(row.hash) ||
    !mime ||
    !Object.hasOwn(PROCESSED_IMAGE_EXT, mime)
  )
    throw new HttpError(404, 'not_found');
  const bytes = await readProcessedImage({
    assetsDir: env().ASSETS_DIR,
    projectId,
    hash: row.hash,
    ext: PROCESSED_IMAGE_EXT[mime as keyof typeof PROCESSED_IMAGE_EXT],
  });
  if (!bytes) {
    // The asset id only: never the path or the file's content.
    console.warn(`asset content: ${assetId.data} is missing or does not match its hash`);
    throw new HttpError(404, 'not_found');
  }
  return new Response(new Uint8Array(bytes), {
    headers: {
      'content-type': mime,
      'content-length': String(bytes.length),
      'x-content-type-options': 'nosniff',
      'cache-control': ASSET_CONTENT_CACHE,
      'content-disposition': 'inline',
    },
  });
});

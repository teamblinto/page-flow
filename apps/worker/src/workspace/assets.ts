import { createHash } from 'node:crypto';
import { constants, lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { ASSETS_MANIFEST_PREFIX, PROCESSED_IMAGE_EXT } from '@page-flow/shared';

const EXTS = Object.values(PROCESSED_IMAGE_EXT).join('|');
const ENTRY_RE = new RegExp(`^${ASSETS_MANIFEST_PREFIX}([0-9a-f]{64})\\.(?:${EXTS})$`);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Bytes of the manifest entry `public/assets/<sha>.<ext>` from `${assetsDir}/processed/<projectId>/` (D20).
 *
 * Every `process` container of a project can write that folder, so its contents are not trusted:
 * the file must be a regular file (never a symlink) and its sha256 must equal the manifest value.
 * Errors carry fixed text and the file name only, never file content. `maxBytes` refuses a larger file before
 * reading it.
 */
export async function readManifestAsset(opts: {
  assetsDir: string;
  projectId: string;
  manifestPath: string;
  hash: string;
  maxBytes?: number;
}): Promise<Buffer> {
  const m = ENTRY_RE.exec(opts.manifestPath);
  if (!m || m[1] !== opts.hash || !UUID_RE.test(opts.projectId)) {
    throw new Error(`bad asset entry: ${opts.manifestPath}`);
  }
  const name = opts.manifestPath.slice(ASSETS_MANIFEST_PREFIX.length);
  const file = path.join(opts.assetsDir, 'processed', opts.projectId, name);

  const before = await lstat(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') throw new Error(`asset ${name} is missing`);
    throw err;
  });
  if (!before.isFile()) throw new Error(`asset ${name} is not a regular file`);
  // O_NOFOLLOW plus the inode check close the gap between lstat and open; O_NONBLOCK keeps a FIFO swapped in after
  // the lstat from blocking the open.
  const fh = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ELOOP') throw new Error(`asset ${name} is not a regular file`);
    if (err.code === 'ENOENT') throw new Error(`asset ${name} is missing`);
    throw err;
  });
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.ino !== before.ino || st.dev !== before.dev) {
      throw new Error(`asset ${name} is not a regular file`);
    }
    let bytes: Buffer;
    if (opts.maxBytes === undefined) bytes = await fh.readFile();
    else {
      if (st.size > opts.maxBytes) throw new Error(`asset ${name} is too large`);
      // Reads at most one byte past the checked size, so a file growing after the stat never passes the cap.
      const buf = Buffer.alloc(st.size + 1);
      let got = 0;
      for (let n = 1; n > 0 && got < buf.length; got += n)
        ({ bytesRead: n } = await fh.read(buf, got, buf.length - got, got));
      if (got > st.size) throw new Error(`asset ${name} changed while it was read`);
      bytes = buf.subarray(0, got);
    }
    if (createHash('sha256').update(bytes).digest('hex') !== opts.hash) {
      throw new Error(`asset ${name} does not match its manifest hash`);
    }
    return bytes;
  } finally {
    await fh.close();
  }
}

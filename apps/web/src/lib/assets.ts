import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assets } from '@page-flow/db';
import { JOBS } from '@page-flow/shared';
import { and, asc, eq } from 'drizzle-orm';
import { HttpError, route } from './api';
import { getDb } from './db';
import { env } from './env';
import { enqueue } from './queue';
import { sniff } from './sniff';

const MAX_BYTES = 20 * 1024 * 1024;
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

// Lives here, not in route.ts, so tests can import it without the `@/` alias.
/** Stores raw uploads (D20) and queues their re-encode in the worker; nothing here decodes an image. */
export const postAssets = route(
  { minRole: 'member', multipart: true },
  async ({ req, params, user }) => {
    const projectId = params.id!;
    const length = Number(req.headers.get('content-length'));
    if (!length || length > MAX_BYTES + MULTIPART_OVERHEAD_BYTES)
      throw new HttpError(413, 'too_large');
    const files = (await req.formData()).getAll('file').filter((f): f is File => f instanceof File);
    if (files.length === 0) throw new HttpError(400, 'no_file');

    const root = env().ASSETS_DIR;
    const rawDir = path.join(/*turbopackIgnore: true*/ root, 'raw', projectId);
    await mkdir(rawDir, { recursive: true });
    // The worker's ASSETS_DIR is read-only, so web creates the folder the intake container writes into.
    await mkdir(path.join(/*turbopackIgnore: true*/ root, 'processed', projectId), {
      recursive: true,
    });
    const created = [];
    for (const file of files) {
      if (file.size > MAX_BYTES) throw new HttpError(413, 'too_large');
      const buf = Buffer.from(await file.arrayBuffer());
      const type = sniff(buf);
      if (!type) throw new HttpError(415, 'unsupported_file_type');
      const hash = createHash('sha256').update(buf).digest('hex');
      const name = `${hash}.${type.ext}`;
      // Written aside and renamed into place, so a failed write never leaves a truncated <hash> file.
      const tmp = path.join(/*turbopackIgnore: true*/ rawDir, `.${randomUUID()}.tmp`);
      try {
        await writeFile(tmp, buf, { flag: 'wx' });
        await rename(tmp, path.join(/*turbopackIgnore: true*/ rawDir, name));
      } catch (err) {
        await rm(tmp, { force: true });
        throw err;
      }
      const [row] = await getDb()
        .insert(assets)
        .values({
          projectId,
          hash,
          size: buf.length,
          mime: type.mime,
          filename: file.name.slice(0, 255),
          path: `raw/${projectId}/${name}`,
          createdBy: user.id,
        })
        .returning({
          id: assets.id,
          hash: assets.hash,
          mime: assets.mime,
          size: assets.size,
          filename: assets.filename,
          status: assets.status,
        });
      await enqueue(JOBS.assetProcess, { projectId, assetId: row!.id });
      created.push(row!);
    }
    return Response.json({ assets: created }, { status: 201 });
  },
);

/** Lists the project's processed uploads; only `ready` ones (D20), never Figma assets (D29e), for the brief UI. */
export const listAssets = route({ minRole: 'member' }, async ({ params }) => {
  const rows = await getDb()
    .select({
      id: assets.id,
      filename: assets.filename,
      mime: assets.mime,
      size: assets.size,
      status: assets.status,
    })
    .from(assets)
    .where(
      and(
        eq(assets.projectId, params.id!),
        eq(assets.status, 'ready'),
        eq(assets.source, 'upload'),
      ),
    )
    .orderBy(asc(assets.createdAt));
  return Response.json({ assets: rows });
});

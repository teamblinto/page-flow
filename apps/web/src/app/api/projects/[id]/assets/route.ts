import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assets } from '@page-flow/db';
import { HttpError, route } from '@/lib/api';
import { getDb } from '@/lib/db';
import { env } from '@/lib/env';
import { sniff } from '@/lib/sniff';

const MAX_BYTES = 20 * 1024 * 1024;
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

export const POST = route({ minRole: 'member', multipart: true }, async ({ req, params, user }) => {
  const projectId = params.id!;
  const length = Number(req.headers.get('content-length'));
  if (!length || length > MAX_BYTES + MULTIPART_OVERHEAD_BYTES)
    throw new HttpError(413, 'too_large');
  const files = (await req.formData()).getAll('file').filter((f): f is File => f instanceof File);
  if (files.length === 0) throw new HttpError(400, 'no_file');

  const dir = path.join(/*turbopackIgnore: true*/ env().ASSETS_DIR, projectId);
  await mkdir(dir, { recursive: true });
  const created = [];
  for (const file of files) {
    if (file.size > MAX_BYTES) throw new HttpError(413, 'too_large');
    const buf = Buffer.from(await file.arrayBuffer());
    const type = sniff(buf);
    if (!type) throw new HttpError(415, 'unsupported_file_type');
    const hash = createHash('sha256').update(buf).digest('hex');
    const name = `${hash}.${type.ext}`;
    await writeFile(path.join(/*turbopackIgnore: true*/ dir, name), buf, { flag: 'wx' }).catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') throw err;
      },
    );
    const [row] = await getDb()
      .insert(assets)
      .values({
        projectId,
        hash,
        size: buf.length,
        mime: type.mime,
        filename: file.name.slice(0, 255),
        path: `${projectId}/${name}`,
        createdBy: user.id,
      })
      .returning({
        id: assets.id,
        hash: assets.hash,
        mime: assets.mime,
        size: assets.size,
        filename: assets.filename,
      });
    created.push(row!);
  }
  return Response.json({ assets: created }, { status: 201 });
});

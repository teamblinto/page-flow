// Runs only inside the page-flow-intake container (D15): no network, read-only rootfs, inputs at /in.
// Usage: intake.mjs parse <assetId>:<pdf|docx|image> ...  (each file is mounted at /in/<assetId>)
//        intake.mjs process  (raw image at /in/source, output written to /out, the only writable mount)
import { createHash, randomUUID } from 'node:crypto';
import { link, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import mammoth from 'mammoth';
import sharp from 'sharp';
import { extractText, getDocumentProxy } from 'unpdf';

// The worker rejects stdout over 1 MB; leave room for the JSON around the texts.
const TEXT_BUDGET_BYTES = 900_000;
const ARG_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(pdf|docx|image)$/;

/** Longest prefix whose JSON encoding fits in maxBytes, never splitting a surrogate pair. */
export function capText(text, maxBytes) {
  const fits = (s) => Buffer.byteLength(JSON.stringify(s)) <= maxBytes;
  if (fits(text)) return { text, truncated: false };
  const cut = (n) => text.slice(0, /[\ud800-\udbff]/.test(text[n - 1] ?? '') ? n - 1 : n);
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(cut(mid))) lo = mid;
    else hi = mid - 1;
  }
  return { text: cut(lo), truncated: true };
}

async function extract(kind, buf) {
  if (kind === 'pdf') {
    // verbosity 0: pdf.js would otherwise print warnings to stdout and corrupt the JSON.
    const pdf = await getDocumentProxy(new Uint8Array(buf), { verbosity: 0 });
    const { totalPages, text } = await extractText(pdf, { mergePages: true });
    return { text, meta: { pages: totalPages } };
  }
  if (kind === 'docx') return { text: (await mammoth.extractRawText({ buffer: buf })).value };
  // No OCR: an image contributes its size only.
  const { width, height } = await sharp(buf).metadata();
  return { text: '', meta: { width, height } };
}

/** @param {{ assetId: string; kind: 'pdf'|'docx'|'image'; file: string }[]} items */
export async function parse(items) {
  const budget = Math.floor(TEXT_BUDGET_BYTES / Math.max(items.length, 1));
  const docs = [];
  for (const { assetId, kind, file } of items) {
    let out;
    try {
      out = await extract(kind, await readFile(file));
    } catch (err) {
      throw new Error(
        `could not read ${kind} upload ${assetId}: ${String(err?.message ?? err).slice(0, 200)}`,
      );
    }
    docs.push({ assetId, kind, ...capText(out.text, budget), ...(out.meta && { meta: out.meta }) });
  }
  return docs;
}

// Decoding a bigger image would exhaust the container's memory cap before sharp notices.
const MAX_INPUT_PIXELS = 50_000_000;
const MAX_DIMENSION = 4096;
// SVG is rasterised so no script, handler or external reference survives; the raw SVG is never served.
const OUTPUT = {
  png: { ext: 'png', mime: 'image/png' },
  jpeg: { ext: 'jpg', mime: 'image/jpeg' },
  webp: { ext: 'webp', mime: 'image/webp' },
  gif: { ext: 'gif', mime: 'image/gif' },
  svg: { ext: 'png', mime: 'image/png', as: 'png' },
};

/** Re-encodes an allowed image. Metadata and any bytes after the image data are dropped by the decode/encode. */
export async function processImage(buf) {
  const { format } = await sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
  const out = OUTPUT[format];
  if (!out) throw new Error(`unsupported image format: ${String(format).slice(0, 20)}`);
  const animated = format === 'gif' || format === 'webp';
  let img = sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS, animated });
  if (format === 'jpeg') img = img.rotate(); // apply EXIF orientation before the EXIF is stripped
  const data = await img
    .resize(MAX_DIMENSION, MAX_DIMENSION, { fit: 'inside', withoutEnlargement: true })
    .toFormat(out.as ?? format)
    .toBuffer();
  const meta = await sharp(data, { animated }).metadata();
  return {
    data,
    hash: createHash('sha256').update(data).digest('hex'),
    ext: out.ext,
    mime: out.mime,
    width: meta.width,
    height: meta.pageHeight ?? meta.height,
  };
}

export async function processFile(file, outDir) {
  let r;
  try {
    r = await processImage(await readFile(file));
  } catch (err) {
    throw new Error(`could not process image: ${String(err?.message ?? err).slice(0, 200)}`);
  }
  // Write a unique temp file, then hard-link it into place: a killed container never leaves a partial
  // final file, and link fails rather than overwrites, so an existing <hash>.<ext> (same bytes by hash)
  // is kept. Leftover temp files are never read.
  const name = `${r.hash}.${r.ext}`;
  const tmp = path.join(outDir, `.partial-${randomUUID()}-${name}`);
  await writeFile(tmp, r.data, { flag: 'wx' });
  try {
    await link(tmp, path.join(outDir, name)).catch((err) => {
      if (err.code !== 'EEXIST') throw err;
    });
  } finally {
    await rm(tmp, { force: true });
  }
  return { hash: r.hash, mime: r.mime, width: r.width, height: r.height };
}

function usage(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

if (import.meta.main) {
  // Library chatter must not reach stdout, which carries only the JSON result.
  console.log = console.info = console.warn = console.debug = console.error;
  const [cmd, ...args] = process.argv.slice(2);
  let run;
  if (cmd === 'process') {
    if (args.length) usage('process takes no arguments');
    run = () => processFile('/in/source', '/out');
  } else if (cmd === 'parse') {
    if (args.length === 0) usage('parse needs at least one <assetId>:<kind>');
    const items = args.map((a) => {
      const m = ARG_RE.exec(a);
      if (!m) usage(`bad argument: ${a.slice(0, 100)}`);
      return { assetId: m[1], kind: m[2], file: `/in/${m[1]}` };
    });
    run = () => parse(items);
  } else usage(`unknown command: ${cmd ?? '(none)'}`);
  try {
    const json = JSON.stringify(await run());
    process.stdout.write(json, () => process.exit(0));
  } catch (err) {
    process.stderr.write(`${err?.message ?? err}\n`);
    process.exit(1);
  }
}

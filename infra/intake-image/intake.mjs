// Runs only inside the page-flow-intake container (D15): no network, read-only rootfs, inputs at /in.
// Usage: intake.mjs parse <assetId>:<pdf|docx|image> ...  (each file is mounted at /in/<assetId>)
import { readFile } from 'node:fs/promises';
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

function usage(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

if (import.meta.main) {
  // Library chatter must not reach stdout, which carries only the JSON result.
  console.log = console.info = console.warn = console.debug = console.error;
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd !== 'parse') usage(`unknown command: ${cmd ?? '(none)'}`);
  if (args.length === 0) usage('parse needs at least one <assetId>:<kind>');
  const items = args.map((a) => {
    const m = ARG_RE.exec(a);
    if (!m) usage(`bad argument: ${a.slice(0, 100)}`);
    return { assetId: m[1], kind: m[2], file: `/in/${m[1]}` };
  });
  try {
    const json = JSON.stringify(await parse(items));
    process.stdout.write(json, () => process.exit(0));
  } catch (err) {
    process.stderr.write(`${err?.message ?? err}\n`);
    process.exit(1);
  }
}

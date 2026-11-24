// Plain Node (no Docker): npm ci && npm test in infra/intake-image.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { capText, parse, processFile, processImage } from './intake.mjs';

const fixture = (name) => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url));
const id = (n) => `00000000-0000-4000-8000-00000000000${n}`;

test('parse extracts PDF and DOCX text and image size', async () => {
  const docs = await parse([
    { assetId: id(1), kind: 'pdf', file: fixture('sample.pdf') },
    { assetId: id(2), kind: 'docx', file: fixture('sample.docx') },
    { assetId: id(3), kind: 'image', file: fixture('sample.png') },
  ]);
  assert.equal(docs.length, 3);
  assert.deepEqual(
    { ...docs[0], text: docs[0].text.trim() },
    {
      assetId: id(1),
      kind: 'pdf',
      text: 'Hello from the PDF fixture',
      truncated: false,
      meta: { pages: 1 },
    },
  );
  assert.equal(docs[1].kind, 'docx');
  assert.equal(docs[1].text.trim(), 'Hello from the DOCX fixture\n\nSecond paragraph');
  assert.deepEqual(docs[2], {
    assetId: id(3),
    kind: 'image',
    text: '',
    truncated: false,
    meta: { width: 3, height: 2 },
  });
});

test('capText keeps the JSON-encoded text within the byte budget', () => {
  assert.deepEqual(capText('short', 100), { text: 'short', truncated: false });
  for (const s of ['a'.repeat(5000), 'é'.repeat(5000), '\u0001'.repeat(5000), '😀'.repeat(5000)]) {
    const { text, truncated } = capText(s, 1000);
    assert.equal(truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(text)) <= 1000);
    assert.ok(text.length > 0);
    assert.ok(!/[\ud800-\udbff]$/.test(text), 'no lone high surrogate at the cut');
  }
});

const cli = (...args) =>
  promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('intake.mjs', import.meta.url)),
    ...args,
  ]);

test('an unknown command exits non-zero', async () => {
  await assert.rejects(cli('nope'), (e) => e.code === 2 && /unknown command/.test(e.stderr));
});

test('parse rejects a bad argument', async () => {
  await assert.rejects(cli('parse', '../etc/passwd:pdf'), (e) => e.code === 2);
  await assert.rejects(cli('parse', `${id(1)}:exe`), (e) => e.code === 2);
  await assert.rejects(cli('parse'), (e) => e.code === 2);
});

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EVIL_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3" onload="alert(1)">' +
    '<script>alert(2)</script><rect width="4" height="3" fill="red" onclick="alert(3)"/></svg>',
);

test('process drops HTML appended to a PNG', async () => {
  const png = await readFile(fixture('sample.png'));
  const polyglot = Buffer.concat([png, Buffer.from('<html><script>alert(1)</script></html>')]);
  const r = await processImage(polyglot);
  assert.equal(r.mime, 'image/png');
  assert.ok(r.data.subarray(0, 8).equals(PNG_SIG));
  assert.ok(!r.data.includes('<html') && !r.data.includes('<script'));
  // The output ends at the IEND chunk and its CRC: nothing trails it.
  assert.equal(r.data.lastIndexOf('IEND'), r.data.length - 8);
  assert.deepEqual([r.width, r.height], [3, 2]);
  assert.equal(r.hash, createHash('sha256').update(r.data).digest('hex'));
});

test('process rasterises an SVG with script and on* handlers to a PNG without them', async () => {
  const r = await processImage(EVIL_SVG);
  assert.equal(r.mime, 'image/png');
  assert.equal(r.ext, 'png');
  assert.ok(r.data.subarray(0, 8).equals(PNG_SIG));
  for (const s of ['<script', 'onload', 'onclick', '<svg', 'alert'])
    assert.ok(!r.data.includes(s), `no ${s}`);
  assert.deepEqual([r.width, r.height], [4, 3]);
});

test('process caps the output dimension', async () => {
  const big = await sharp({ create: { width: 5000, height: 100, channels: 3, background: '#fff' } })
    .png()
    .toBuffer();
  assert.equal((await processImage(big)).width, 4096);
});

test('process strips EXIF metadata', async () => {
  const jpg = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#000' } })
    .jpeg()
    .withExif({ IFD0: { Copyright: 'secret-gps-owner' } })
    .toBuffer();
  assert.ok(jpg.includes('secret-gps-owner'));
  const r = await processImage(jpg);
  assert.equal(r.mime, 'image/jpeg');
  assert.ok(!r.data.includes('secret-gps-owner') && !r.data.includes('Exif'));
});

test('process rejects a type that is not an allowed image', async () => {
  await assert.rejects(processImage(Buffer.from('<html></html>')));
  const tiff = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#000' } })
    .tiff()
    .toBuffer();
  await assert.rejects(processImage(tiff), /unsupported image format/);
});

test('processFile writes <sha256>.<ext> and is idempotent', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'intake-'));
  try {
    const src = path.join(dir, 'source');
    await writeFile(src, EVIL_SVG);
    const out = path.join(dir, 'out');
    await mkdir(out);
    // Two assets with the same bytes processed at once, then a retry: all succeed with one final file.
    const [first, second] = await Promise.all([processFile(src, out), processFile(src, out)]);
    assert.deepEqual(second, first);
    assert.deepEqual(await processFile(src, out), first);
    assert.deepEqual(Object.keys(first), ['hash', 'mime', 'width', 'height']);
    assert.deepEqual(await readdir(out), [`${first.hash}.png`]);
    const bytes = await readFile(path.join(out, `${first.hash}.png`));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), first.hash);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('process takes no arguments', async () => {
  await assert.rejects(cli('process', '/etc/passwd'), (e) => e.code === 2);
});

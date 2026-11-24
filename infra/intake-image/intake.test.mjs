// Plain Node (no Docker): npm ci && npm test in infra/intake-image.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { capText, parse } from './intake.mjs';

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

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readManifestAsset } from './assets.js';

const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const sha = createHash('sha256').update(bytes).digest('hex');

describe('readManifestAsset', () => {
  let assetsDir = '';
  const projectId = randomUUID();
  const dir = () => path.join(assetsDir, 'processed', projectId);
  const entry = `public/assets/${sha}.png`;

  beforeAll(async () => {
    assetsDir = await mkdtemp(path.join(tmpdir(), 'pf-assets-'));
    await mkdir(dir(), { recursive: true });
  });
  afterAll(() => rm(assetsDir, { recursive: true, force: true }));

  it('returns the processed bytes from processed/<projectId>/ when the hash matches', async () => {
    await writeFile(path.join(dir(), `${sha}.png`), bytes);
    const got = await readManifestAsset({ assetsDir, projectId, manifestPath: entry, hash: sha });
    expect(got.equals(bytes)).toBe(true);
  });

  it('never reads the pre-D20 layout <assetsDir>/<projectId>/<name>', async () => {
    const other = randomUUID();
    await mkdir(path.join(assetsDir, other), { recursive: true });
    await writeFile(path.join(assetsDir, other, `${sha}.png`), bytes);
    await expect(
      readManifestAsset({ assetsDir, projectId: other, manifestPath: entry, hash: sha }),
    ).rejects.toThrow(`asset ${sha}.png is missing`);
  });

  it('refuses a tampered file with fixed text that holds no file content', async () => {
    const tampered = randomUUID();
    await mkdir(path.join(assetsDir, 'processed', tampered), { recursive: true });
    await writeFile(path.join(assetsDir, 'processed', tampered, `${sha}.png`), 'SECRET-CONTENT');
    const err = await readManifestAsset({
      assetsDir,
      projectId: tampered,
      manifestPath: entry,
      hash: sha,
    }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(`asset ${sha}.png does not match its manifest hash`);
    expect((err as Error).message).not.toContain('SECRET');
  });

  it('refuses a symlink even when its target has the right bytes', async () => {
    const linked = randomUUID();
    await mkdir(path.join(assetsDir, 'processed', linked), { recursive: true });
    const outside = path.join(assetsDir, `outside-${linked}.png`);
    await writeFile(outside, bytes);
    await symlink(outside, path.join(assetsDir, 'processed', linked, `${sha}.png`));
    await expect(
      readManifestAsset({ assetsDir, projectId: linked, manifestPath: entry, hash: sha }),
    ).rejects.toThrow(`asset ${sha}.png is not a regular file`);
  });

  it('refuses a directory in place of the file', async () => {
    const d = randomUUID();
    await mkdir(path.join(assetsDir, 'processed', d, `${sha}.png`), { recursive: true });
    await expect(
      readManifestAsset({ assetsDir, projectId: d, manifestPath: entry, hash: sha }),
    ).rejects.toThrow(`asset ${sha}.png is not a regular file`);
  });

  it.each([
    ['a name that is not the hash', `public/assets/logo.png`, sha],
    ['a manifest value that differs from the name', entry, 'a'.repeat(64)],
    ['an unknown extension', `public/assets/${sha}.svg`, sha],
    ['a traversal', `public/assets/../${sha}.png`, sha],
    ['a nested path', `public/assets/x/${sha}.png`, sha],
    ['a path outside public/assets/', `src/${sha}.png`, sha],
  ])('refuses %s before touching the disk', async (_label, manifestPath, hash) => {
    await expect(readManifestAsset({ assetsDir, projectId, manifestPath, hash })).rejects.toThrow(
      /^bad asset entry: /,
    );
  });

  it('refuses a project id that is not a uuid', async () => {
    await expect(
      readManifestAsset({ assetsDir, projectId: '../x', manifestPath: entry, hash: sha }),
    ).rejects.toThrow(/^bad asset entry: /);
  });
});

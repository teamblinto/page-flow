import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyExactEdit, resolveWorkspacePath, simpleDiff, writeDenyReason } from './tools.js';

let base: string;
let root: string;
let canSymlink = true;

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'pf-tools-'));
  root = path.join(base, 'ws');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(base, 'outside'));
  await writeFile(path.join(root, 'src/App.tsx'), 'x');
  try {
    await symlink(path.join(base, 'outside'), path.join(root, 'src/escape'), 'dir');
    await symlink(
      path.join(base, 'outside/secret.txt'),
      path.join(root, 'src/dangling.tsx'),
      'file',
    );
  } catch {
    canSymlink = false; // Windows without developer mode
  }
});

afterAll(() => rm(base, { recursive: true, force: true }));

describe('resolveWorkspacePath', () => {
  it('accepts normal relative paths', async () => {
    expect((await resolveWorkspacePath(root, 'src/App.tsx')).rel).toBe('src/App.tsx');
    expect(
      (await resolveWorkspacePath(root, './src//sections/custom/New.tsx', { write: true })).rel,
    ).toBe('src/sections/custom/New.tsx');
  });

  it.each([
    '../x',
    'src/../../x',
    '/etc/passwd',
    'C:\\Windows\\x',
    '\\\\server\\x',
    '..\\x',
    '',
    '.',
    'a\0b',
  ])('rejects %j', async (p) => {
    await expect(resolveWorkspacePath(root, p)).rejects.toThrow();
  });

  it('rejects symlink escapes', async ({ skip }) => {
    if (!canSymlink) skip();
    await expect(resolveWorkspacePath(root, 'src/escape/secret.txt')).rejects.toThrow(/outside/);
    await expect(resolveWorkspacePath(root, 'src/dangling.tsx', { write: true })).rejects.toThrow(
      /symlink/,
    );
  });

  it.each([
    'package.json',
    'pnpm-lock.yaml',
    'vite.config.ts',
    'tailwind.config.js',
    'eslint.config.mjs',
    'tsconfig.json',
    'tsconfig.app.json',
    '.github/workflows/ci.yml',
    'Dockerfile',
    '.env',
    '.env.local',
    'node_modules/x/index.js',
    'src/package.json',
    'public/assets/logo.png',
    'public/assets/img/a.svg',
  ])('denies writes to %s', async (p) => {
    expect(writeDenyReason(p)).not.toBeNull();
    await expect(resolveWorkspacePath(root, p, { write: true })).rejects.toThrow();
  });

  it('allows reads of config files but not writes', async () => {
    expect((await resolveWorkspacePath(root, 'package.json')).rel).toBe('package.json');
    expect(writeDenyReason('src/App.tsx')).toBeNull();
  });

  it.each([
    './public/assets/x',
    'public//assets/x',
    'src/../public/assets/x',
    'Public/Assets/x.svg',
    'PUBLIC/assets/x',
    '.\\public\\ASSETS\\x',
  ])('denies writes to asset path variant %j', async (p) => {
    await expect(resolveWorkspacePath(root, p, { write: true })).rejects.toThrow(/assets/i);
  });

  it('explains that assets are not text files', () => {
    expect(writeDenyReason('public/assets/logo.png')).toMatch(/assets/);
    expect(writeDenyReason('public/robots.txt')).toBeNull();
  });
});

describe('applyExactEdit', () => {
  it('replaces a unique match', () => {
    expect(applyExactEdit('a Hello b', 'Hello', 'Hi')).toBe('a Hi b');
  });
  it('rejects a missing match', () => {
    expect(() => applyExactEdit('abc', 'x', 'y')).toThrow(/not found/);
  });
  it('rejects an ambiguous match, including overlapping ones', () => {
    expect(() => applyExactEdit('x x', 'x', 'y')).toThrow(/more than once/);
    expect(() => applyExactEdit('aaa', 'aa', 'b')).toThrow(/more than once/);
  });
  it('rejects an empty old_string', () => {
    expect(() => applyExactEdit('abc', '', 'y')).toThrow();
  });
  it('treats $ patterns in the replacement literally', () => {
    expect(applyExactEdit('price', 'price', '$& $1')).toBe('$& $1');
  });
});

describe('simpleDiff', () => {
  it('shows only the changed region', () => {
    expect(simpleDiff('f', 'a\nb\nc', 'a\nB\nc')).toBe('--- a/f\n+++ b/f\n@@ -2,1 +2,1 @@\n-b\n+B');
  });
});

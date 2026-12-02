import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyExactEdit,
  contentDenyReason,
  createFileTools,
  readResolvedText,
  readWorkspaceFile,
  resolveWorkspacePath,
  simpleDiff,
  writeDenyReason,
  writeTracked,
  type ToolState,
} from './tools.js';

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
    await expect(resolveWorkspacePath(root, 'src/escape/secret.txt')).rejects.toThrow(/symlink/);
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

// P10.7 F1: the workspace is shared with project containers, so the worker must not follow a planted symlink.
describe('symlink-safe workspace reads and writes', () => {
  const state = (): ToolState => ({
    changed: new Map(),
    finished: false,
    summary: '',
    codeEdits: 0,
    checkedEdits: 0,
  });
  const emit = async () => undefined;

  it('refuses a symlink in any path component', async ({ skip }) => {
    if (!canSymlink) skip();
    await mkdir(path.join(base, 'outside'), { recursive: true });
    await writeFile(path.join(base, 'outside/theme.css'), 'SECRET');
    await expect(readWorkspaceFile(root, 'src/escape/theme.css')).rejects.toThrow(/symlink/);
    await expect(readWorkspaceFile(root, 'src/dangling.tsx')).rejects.toThrow(/symlink/);
  });

  it('readResolvedText does not follow a final symlink planted after resolution', async ({
    skip,
  }) => {
    // O_NOFOLLOW is POSIX-only; the worker runs on Linux.
    if (!canSymlink || process.platform === 'win32') skip();
    const target = path.join(base, 'outside/environ');
    await writeFile(target, 'API_KEY=x');
    const abs = path.join(root, 'src/swapped.css');
    await symlink(target, abs, 'file');
    await expect(readResolvedText(abs, 'src/swapped.css')).rejects.toThrow(/symlink/);
  });

  it('readResolvedText refuses a directory', async () => {
    await expect(readResolvedText(path.join(root, 'src'), 'src')).rejects.toThrow(/regular file/);
  });

  it('writeTracked does not write through a symlink planted after resolution', async ({ skip }) => {
    // O_NOFOLLOW is POSIX-only; the worker runs on Linux.
    if (!canSymlink || process.platform === 'win32') skip();
    const target = path.join(base, 'outside/victim.tsx');
    await writeFile(target, 'original');
    const abs = path.join(root, 'src/victim.tsx');
    await symlink(target, abs, 'file');
    await expect(
      writeTracked(
        { emit, state: state() },
        { rel: 'src/victim.tsx', abs, before: 'original', after: 'pwned' },
      ),
    ).rejects.toThrow(/symlink/);
    expect(await readFile(target, 'utf8')).toBe('original');
  });

  it('create_file allows only .tsx, .ts and .css under the custom folder', async () => {
    await mkdir(path.join(root, 'src/sections/custom'), { recursive: true });
    const tools = createFileTools({ root, emit, state: state() });
    const create = (p: string) =>
      tools.create_file!.execute!({ path: p, content: 'x' }, { toolCallId: 't', messages: [] });
    await expect(create('src/sections/custom/p.js')).rejects.toThrow(/\.tsx, \.ts or \.css/);
    await expect(create('src/sections/custom/p.mjs')).rejects.toThrow(/\.tsx, \.ts or \.css/);
    await expect(create('src/sections/custom/Ok.tsx')).resolves.toMatchObject({ ok: true });
  });

  it('refuses Tailwind @plugin/@config and non-stylesheet @import in CSS writes', async () => {
    await writeFile(path.join(root, 'src/index.css'), "@import 'tailwindcss';\n");
    const tools = createFileTools({ root, emit, state: state() });
    const edit = (n: string) =>
      tools.edit_file!.execute!(
        { path: 'src/index.css', old_string: "@import 'tailwindcss';", new_string: n },
        { toolCallId: 't', messages: [] },
      );
    await expect(
      edit('@import \'tailwindcss\';\n@plugin "./sections/custom/p.js";'),
    ).rejects.toThrow(/@plugin/);
    await expect(
      edit('@import \'tailwindcss\';\n@reference "./sections/custom/s.ts";'),
    ).rejects.toThrow(/@reference/);
    expect(await readFile(path.join(root, 'src/index.css'), 'utf8')).toBe(
      "@import 'tailwindcss';\n",
    );
  });
});

describe('contentDenyReason', () => {
  it.each([
    "@import 'tailwindcss';\n@import './theme.css';\n@source '../../node_modules/@page-flow/lp-kit';",
    '@theme { --color-primary: #000; }',
    '@import "../shared.css";',
    "/* a comment */ @import 'tailwindcss' layer(base);\n@utility tab-4 { tab-size: 4; }",
    '@media (min-width: 40rem) { .a { @apply p-4; } }\n@keyframes spin { to { rotate: 1turn; } }',
    '@custom-variant dark (&:where(.dark, .dark *));\n@source inline("underline");',
  ])('allows %j', (css) => expect(contentDenyReason('src/index.css', css)).toBeNull());

  it.each([
    '@plugin "./x.js";',
    '@PLUGIN "./x.js";',
    "@config './tailwind.config.js';",
    "@import './sections/custom/p.js';",
    '@import url(https://evil.example/x.css);',
    "@import 'some-package';",
    // Re-review R1: Tailwind reads an @reference target as CSS whatever its extension.
    '@reference "./sections/custom/s.ts";',
    "@reference './x.css?raw';",
    '@import"./p.ts";',
    '@\\70 lugin "./p.js";',
    // Re-review R2: Tailwind strips comments inside at-rule names.
    '@plu/**/gin "./p.ts";',
    '@con/**/fig "./c.ts";',
    '@im/**/port "./s.ts";',
    '@refer/**/ence "./s.ts";',
    '@import/**/"./s.ts";',
    '@unknown-rule x;',
    '.a { content: "\\201C"; }',
  ])('refuses %j', (css) => expect(contentDenyReason('src/a.css', css)).not.toBeNull());

  it('refuses @plugin and @config in any file, since a .ts file can be read as CSS', () => {
    expect(
      contentDenyReason('src/sections/custom/s.ts', 'export {}; // @plugin "./p.ts";'),
    ).not.toBeNull();
    expect(contentDenyReason('src/App.tsx', "const a = '@config x';")).not.toBeNull();
  });

  // Re-review R3: a .ts file compiled as CSS through a Vite query, with a comment inside the at-rule name.
  it('refuses the .ts-as-CSS chain', () => {
    expect(contentDenyReason('src/sections/custom/s.ts', '@plu/**/gin "./p.ts";')).not.toBeNull();
    expect(contentDenyReason('src/sections/custom/s.ts', '@plu\\gin "./p.ts";')).not.toBeNull();
    expect(
      contentDenyReason('src/main.tsx', "import './sections/custom/s.ts?x&lang.css';"),
    ).not.toBeNull();
    expect(contentDenyReason('src/main.tsx', "import './a.ts?index=0.css';")).not.toBeNull();
  });

  it('allows other code', () => {
    expect(contentDenyReason('src/App.tsx', 'export default () => <p>@hello</p>;')).toBeNull();
  });
});

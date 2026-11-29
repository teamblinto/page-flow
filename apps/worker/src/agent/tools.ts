import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { RunEvent } from '@page-flow/shared';

const CUSTOM_DIR = 'src/sections/custom/';
// Custom sections are browser code checked by tsc and the ESLint guard; a .js/.mjs file escapes both.
const CUSTOM_EXT = /\.(tsx?|css)$/;
const MAX_READ_BYTES = 200_000;
const LOCKFILES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
]);

/** Normalises a model-supplied path to a clean posix path relative to the workspace, or throws. */
export function normaliseRelPath(input: string): string {
  if (typeof input !== 'string' || input.trim() === '' || input.includes('\0')) {
    throw new Error('path must be a non-empty relative path');
  }
  const p = input.replaceAll('\\', '/');
  if (p.startsWith('/') || /^[a-zA-Z]:/.test(p) || p.startsWith('~')) {
    throw new Error(`absolute paths are not allowed: ${input}`);
  }
  const rel = path.posix.normalize(p);
  if (rel === '.' || rel === '..' || rel.startsWith('../')) {
    throw new Error(`path escapes the workspace: ${input}`);
  }
  return rel;
}

/** Why a workspace-relative path may not be written, or null if it may. */
export function writeDenyReason(rel: string): string | null {
  const segments = rel.split('/');
  const base = (segments.at(-1) ?? '').toLowerCase();
  if (segments.some((s) => s === '.github' || s === '.git' || s === 'node_modules')) {
    return 'CI, git and dependency folders are read-only';
  }
  if (base === 'package.json' || LOCKFILES.has(base))
    return 'package manifests and lockfiles are read-only';
  if (base.startsWith('tsconfig') || /\.config\.[^/]+$/.test(base))
    return 'config files are read-only';
  if (base.startsWith('dockerfile') || base === '.dockerignore')
    return 'Docker files are read-only';
  if (base.startsWith('.env')) return 'env files are read-only';
  // createVersion rejects these paths: assets live in ASSETS_DIR, not as text in a version.
  // Case-insensitive so a case-insensitive filesystem cannot reach a real asset via Public/Assets/.
  if (rel.toLowerCase().startsWith('public/assets/'))
    return 'public/assets/ holds uploaded images and is read-only; reference existing assets by path';
  return null;
}

async function realpathOfNearestExisting(p: string): Promise<string> {
  for (let cur = p; ; cur = path.dirname(cur)) {
    try {
      return path.join(await realpath(cur), path.relative(cur, p));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(cur) === cur) throw err;
    }
  }
}

const isInside = (root: string, p: string) => {
  const r = path.relative(root, p);
  return r !== '' && !r.startsWith('..') && !path.isAbsolute(r);
};

/**
 * The workspace is shared with project containers, so any component of a path may have been swapped for
 * a symlink (P10.7 F1). Refuses a symlink anywhere between the root and the target.
 */
async function assertNoSymlinkComponents(root: string, rel: string, input: string) {
  let cur = root;
  for (const segment of rel.split('/')) {
    cur = path.join(cur, segment);
    const stat = await lstat(cur).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
      throw err;
    });
    if (!stat) return;
    if (stat.isSymbolicLink()) throw new Error(`symlinks are not allowed: ${input}`);
  }
}

/**
 * Reads a resolved workspace file without following a final symlink (O_NOFOLLOW), and only if it is a
 * regular file. Every worker read of workspace text goes through here or readWorkspaceFile.
 */
export async function readResolvedText(abs: string, rel: string): Promise<string> {
  const fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW).catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ELOOP') throw new Error(`symlinks are not allowed: ${rel}`);
      throw err;
    },
  );
  try {
    const stat = await fh.stat();
    if (!stat.isFile()) throw new Error(`${rel} is not a regular file`);
    if (stat.size > MAX_READ_BYTES) throw new Error(`${rel} is too large to read`);
    return await fh.readFile('utf8');
  } finally {
    await fh.close();
  }
}

/** resolveWorkspacePath + readResolvedText. */
export async function readWorkspaceFile(
  root: string,
  input: string,
): Promise<{ rel: string; content: string }> {
  const { rel, abs } = await resolveWorkspacePath(root, input);
  return { rel, content: await readResolvedText(abs, rel) };
}

// At-rules agent-written CSS may use. Tailwind runs the JS a `@plugin`/`@config` names in Node inside Vite and
// reads an `@import`/`@reference` target as CSS whatever its extension, and it strips comments and escapes in
// at-rule names first (P10.7 F1, re-review R1, R2), so CSS is checked against an allow-list, not a deny-list.
const CSS_AT_RULES = new Set([
  'import',
  'reference',
  'theme',
  'source',
  'utility',
  'custom-variant',
  'variant',
  'apply',
  'layer',
  'media',
  'supports',
  'container',
  'keyframes',
  'font-face',
  'property',
  'starting-style',
  'charset',
]);

/**
 * Why `content` may not be written to `rel`, or null. CSS: no backslash (an escape could spell any at-rule),
 * comments removed, then every at-rule must be in CSS_AT_RULES and `@import`/`@reference` may only name
 * `tailwindcss` or a relative `.css` file. Any file: no `@plugin`/`@config` text, as defence in depth.
 */
export function contentDenyReason(rel: string, content: string): string | null {
  // Defence in depth only: each dev server's own network is what contains code that slips past (P10.7 F4).
  const plain = content.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '').replaceAll('\\', '');
  if (/@\s*(plugin|config)/i.test(plain)) return '@plugin and @config are not allowed';
  // Vite and @tailwindcss/vite compile any module requested with one of these queries as CSS (re-review R3).
  if (/lang\.css|index=\d+\.css/i.test(content)) return 'CSS query imports are not allowed';
  if (!rel.toLowerCase().endsWith('.css')) return null;
  if (content.includes('\\')) return 'backslash escapes are not allowed in CSS';
  // One pass, so a "/*" inside a string or a quote inside a comment is read the way a CSS parser reads it.
  const TOKENS = /\/\*[\s\S]*?(?:\*\/|$)|"[^"\n]*(?:"|$)|'[^'\n]*(?:'|$)/g;
  const css = content.replace(TOKENS, (t) => (t.startsWith('/*') ? ' ' : t));
  const bare = content.replace(TOKENS, (t) => (t.startsWith('/*') ? ' ' : '""'));
  for (const m of bare.matchAll(/@([^\s'"(;{]*)/g)) {
    const name = (m[1] ?? '').toLowerCase();
    if (!CSS_AT_RULES.has(name)) return `@${name} is not an allowed CSS at-rule`;
  }
  for (const m of css.matchAll(/@(import|reference)\b\s*(?:url\(\s*)?(['"]?)([^'")\s;]*)\2/gi)) {
    const target = m[3] ?? '';
    if (target !== 'tailwindcss' && !/^\.{1,2}\/[^:?#]*\.css$/i.test(target)) {
      return `@${m[1]!.toLowerCase()} may only name tailwindcss or a relative .css file, not "${target}"`;
    }
  }
  return null;
}

/**
 * Resolves a model-supplied path inside the workspace. Rejects traversal, absolute paths and
 * symlinks (anywhere in the chain) that point outside; with `write`, also the deny-list.
 */
export async function resolveWorkspacePath(
  root: string,
  input: string,
  opts: { write?: boolean } = {},
): Promise<{ rel: string; abs: string }> {
  const rel = normaliseRelPath(input);
  if (opts.write) {
    const reason = writeDenyReason(rel);
    if (reason) throw new Error(`${rel}: ${reason}`);
  }
  const abs = path.resolve(root, rel);
  if (!isInside(path.resolve(root), abs)) throw new Error(`path escapes the workspace: ${input}`);
  await assertNoSymlinkComponents(path.resolve(root), rel, input);
  const realRoot = await realpath(root);
  if (!isInside(realRoot, await realpathOfNearestExisting(abs))) {
    throw new Error(`path resolves outside the workspace: ${input}`);
  }
  return { rel, abs };
}

/** Replaces the single exact occurrence of `oldString`, or throws if it is missing or ambiguous. */
export function applyExactEdit(content: string, oldString: string, newString: string): string {
  if (oldString === '') throw new Error('old_string must not be empty');
  const first = content.indexOf(oldString);
  if (first === -1)
    throw new Error('old_string not found; read the file and copy the text exactly');
  if (content.indexOf(oldString, first + 1) !== -1) {
    throw new Error('old_string matches more than once; include more surrounding context');
  }
  return content.slice(0, first) + newString + content.slice(first + oldString.length);
}

/** A unified-style hunk covering the changed region (common prefix/suffix lines trimmed). */
export function simpleDiff(rel: string, before: string, after: string): string {
  const a = before === '' ? [] : before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const removed = a.slice(start, endA).map((l) => `-${l}`);
  const added = b.slice(start, endB).map((l) => `+${l}`);
  const header = `--- a/${rel}\n+++ b/${rel}\n@@ -${start + 1},${endA - start} +${start + 1},${endB - start} @@`;
  return [header, ...removed, ...added].join('\n');
}

export type ToolState = {
  /** Final content of every file written in this run, by workspace-relative path. */
  changed: Map<string, string>;
  finished: boolean;
  summary: string;
  /** edit_file/create_file writes (and structured edits no schema can check) so far. */
  codeEdits: number;
  /** codeEdits as of the start of the last passing run_checks. */
  checkedEdits: number;
};

/** Writes a workspace file, records it as changed in this run and emits its diff. */
export async function writeTracked(
  opts: { emit: (e: RunEvent) => Promise<unknown>; state: ToolState },
  file: { rel: string; abs: string; before: string; after: string },
): Promise<void> {
  const { rel, abs, before, after } = file;
  const denied = contentDenyReason(rel, after);
  if (denied) throw new Error(`${rel}: ${denied}`);
  await mkdir(path.dirname(abs), { recursive: true });
  // O_NOFOLLOW and the fstat check: a symlink or special file planted after the path was resolved is refused.
  const flags =
    constants.O_WRONLY |
    constants.O_NOFOLLOW |
    (before === '' ? constants.O_CREAT | constants.O_EXCL : 0);
  const fh = await open(abs, flags, 0o644).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ELOOP') throw new Error(`symlinks are not allowed: ${rel}`);
    throw err;
  });
  try {
    if (!(await fh.stat()).isFile()) throw new Error(`${rel} is not a regular file`);
    await fh.truncate(0);
    await fh.writeFile(after, 'utf8');
  } finally {
    await fh.close();
  }
  opts.state.changed.set(rel, after);
  await opts.emit({ type: 'file_diff', path: rel, diff: simpleDiff(rel, before, after) });
}

export function createFileTools(opts: {
  root: string;
  emit: (e: RunEvent) => Promise<unknown>;
  state: ToolState;
}): ToolSet {
  const { root, emit, state } = opts;

  const write = (rel: string, abs: string, before: string, after: string) =>
    writeTracked({ emit, state }, { rel, abs, before, after });

  return {
    read_file: tool({
      description: 'Read a UTF-8 text file from the project workspace.',
      inputSchema: z.object({
        path: z.string().describe('Path relative to the project root, e.g. src/App.tsx'),
      }),
      execute: async ({ path: p }) => {
        const { rel, content } = await readWorkspaceFile(root, p);
        return { path: rel, content };
      },
    }),
    edit_file: tool({
      description:
        'Replace one exact, unique occurrence of old_string with new_string in an existing file. Fails if old_string is missing or appears more than once.',
      inputSchema: z.object({ path: z.string(), old_string: z.string(), new_string: z.string() }),
      execute: async ({ path: p, old_string, new_string }) => {
        // Counted before any await, so a finish in the same step already sees it.
        state.codeEdits++;
        const { rel, abs } = await resolveWorkspacePath(root, p, { write: true });
        const before = await readResolvedText(abs, rel);
        await write(rel, abs, before, applyExactEdit(before, old_string, new_string));
        return { ok: true, path: rel };
      },
    }),
    create_file: tool({
      description: `Create a new file. Only allowed under ${CUSTOM_DIR}; fails if the file exists.`,
      inputSchema: z.object({ path: z.string(), content: z.string() }),
      execute: async ({ path: p, content }) => {
        state.codeEdits++;
        const { rel, abs } = await resolveWorkspacePath(root, p, { write: true });
        if (!rel.startsWith(CUSTOM_DIR))
          throw new Error(`new files may only be created under ${CUSTOM_DIR}`);
        if (!CUSTOM_EXT.test(rel)) throw new Error('new files must be .tsx, .ts or .css');
        if (content === '') throw new Error('content must not be empty');
        await write(rel, abs, '', content);
        return { ok: true, path: rel };
      },
    }),
    finish: tool({
      description:
        'Call once when the requested change is complete, with a one-sentence summary for the user.',
      inputSchema: z.object({ summary: z.string().min(1).max(500) }),
      execute: async ({ summary }) => {
        if (state.codeEdits > state.checkedEdits) {
          throw new Error(
            'edit_file or create_file changed code: call run_checks and fix any errors before finish',
          );
        }
        state.finished = true;
        state.summary = summary;
        return { ok: true };
      },
    }),
  };
}

import { eq } from 'drizzle-orm';
import { projects, type Db } from '@page-flow/db';
import { runOneShot } from './docker.js';

const CHECK_MEMORY = 1200 * 1024 ** 2;
const CHECK_TIMEOUT_MS = 2 * 60_000;
// Errors go back to the model and onto the stream; a few dozen are enough to act on.
const MAX_ERRORS = 50;
const FALLBACK_TAIL = 2000;

const TSC_LINE = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
const ESLINT_FILE = /^\/workspace\/(\S.*)$/;
const ESLINT_PROBLEM = /^\s+(\d+):(\d+)\s+error\s+(.+?)(?:\s{2,}(\S+))?$/;

// shortcut: tsc's indented continuation lines (e.g. nested "Type X is not assignable" detail) are dropped, upgrade if the model struggles to repair from the first line alone.
function parseTsc(output: string): string[] {
  return output.split(/\r?\n/).flatMap((l) => {
    const m = TSC_LINE.exec(l);
    return m ? [`${m[1]!.replace(/^\/workspace\//, '')}:${m[2]}:${m[3]} ${m[4]}: ${m[5]}`] : [];
  });
}

/** ESLint's default (stylish) format: a file path line, then indented `line:col  error  message  rule` lines. */
function parseEslint(output: string): string[] {
  const errors: string[] = [];
  let file = '';
  for (const l of output.split(/\r?\n/)) {
    const f = ESLINT_FILE.exec(l);
    if (f) file = f[1]!;
    const p = ESLINT_PROBLEM.exec(l);
    if (p && file) errors.push(`${file}:${p[1]}:${p[2]} ${p[3]}${p[4] ? ` (${p[4]})` : ''}`);
  }
  return errors;
}

const CHECKS = [
  { name: 'tsc', cmd: ['pnpm', 'exec', 'tsc', '--noEmit', '--pretty', 'false'], parse: parseTsc },
  {
    name: 'eslint',
    cmd: ['pnpm', 'exec', 'eslint', '--quiet', '--no-color', '.'],
    parse: parseEslint,
  },
];

/** Runs `tsc --noEmit` and ESLint on `dir` (relative to WORKSPACES_DIR) in the build slot: offline, non-root, memory-capped. */
export async function runChecks(
  ctx: { db: Db },
  {
    projectId,
    slug,
    dir,
    signal,
  }: { projectId: string; slug: string; dir: string; signal?: AbortSignal },
): Promise<{ ok: boolean; errors: string[] }> {
  const [project] = await ctx.db
    .select({ slug: projects.slug, kitVersion: projects.kitVersion })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!project || project.slug !== slug)
    throw new Error(`project ${projectId} has no slug ${slug}`);

  let ok = true;
  const errors: string[] = [];
  for (const check of CHECKS) {
    signal?.throwIfAborted();
    const { exitCode, output } = await runOneShot({
      projectId,
      slug,
      kitVersion: project.kitVersion,
      dir,
      readOnly: true,
      cmd: check.cmd,
      memoryBytes: CHECK_MEMORY,
      timeoutMs: CHECK_TIMEOUT_MS,
      signal,
    });
    // A killed check's output is not a result.
    signal?.throwIfAborted();
    if (exitCode === 0) continue;
    ok = false;
    const found = check.parse(output);
    // A crash, timeout or OOM prints nothing parseable; the tail still tells the model what happened.
    errors.push(
      ...(found.length
        ? found
        : [`${check.name} exited with ${exitCode}:\n${output.slice(-FALLBACK_TAIL)}`]),
    );
  }
  return { ok, errors: errors.slice(0, MAX_ERRORS) };
}

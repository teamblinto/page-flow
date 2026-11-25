import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '@page-flow/db';
import { runChecks } from './checks.js';

const fake = vi.hoisted(() => ({
  runOneShot:
    vi.fn<
      (opts: { cmd: string[]; dir: string }) => Promise<{ exitCode: number; output: string }>
    >(),
}));
vi.mock('./docker.js', () => fake);

// Real output from tsc 6 (--pretty false) and ESLint 9 (stylish), as the TTY container returns it.
const TSC_FAIL = [
  "src/App.tsx(1,14): error TS2322: Type 'string' is not assignable to type 'number'.",
  "src/App.tsx(3,3): error TS2345: Argument of type 'number' is not assignable to parameter of type 'string'.",
  '',
].join('\r\n');
const ESLINT_FAIL = [
  '',
  '/workspace/src/sections/custom/X.tsx',
  "  1:25  error  Unexpected use of 'fetch'. fetch is banned in custom sections (no network or eval APIs)  no-restricted-globals",
  '',
  '✖ 1 problem (1 error, 0 warnings)',
  '',
].join('\r\n');

const ctx = {
  db: {
    select: () => ({
      from: () => ({ where: async () => [{ slug: 'acme', kitVersion: '1.2.3' }] }),
    }),
  } as unknown as Db,
};
const args = { projectId: '00000000-0000-4000-8000-000000000001', slug: 'acme', dir: 'acme' };

const outputs = (tsc: [number, string], eslint: [number, string]) =>
  fake.runOneShot.mockImplementation(async ({ cmd }) => {
    const [exitCode, output] = cmd.includes('tsc') ? tsc : eslint;
    return { exitCode, output };
  });

describe('runChecks', () => {
  beforeEach(() => {
    fake.runOneShot.mockReset();
  });

  it('runs tsc and ESLint offline in the build slot on the given dir', async () => {
    outputs([0, ''], [0, '']);
    expect(await runChecks(ctx, args)).toEqual({ ok: true, errors: [] });
    const calls = fake.runOneShot.mock.calls.map(([o]) => o);
    expect(calls.map((o) => o.cmd)).toEqual([
      ['pnpm', 'exec', 'tsc', '--noEmit', '--pretty', 'false'],
      ['pnpm', 'exec', 'eslint', '--quiet', '--no-color', '.'],
    ]);
    expect(calls.every((o) => o.dir === 'acme')).toBe(true);
    expect(calls[0]).toMatchObject({
      projectId: args.projectId,
      slug: 'acme',
      kitVersion: '1.2.3',
    });
  });

  it('a type error gives ok: false with the file and line', async () => {
    outputs([2, TSC_FAIL], [0, '']);
    const r = await runChecks(ctx, args);
    expect(r.ok).toBe(false);
    expect(r.errors).toEqual([
      "src/App.tsx:1:14 TS2322: Type 'string' is not assignable to type 'number'.",
      "src/App.tsx:3:3 TS2345: Argument of type 'number' is not assignable to parameter of type 'string'.",
    ]);
  });

  it('reports ESLint errors with workspace-relative paths', async () => {
    outputs([0, ''], [1, ESLINT_FAIL]);
    const r = await runChecks(ctx, args);
    expect(r).toEqual({
      ok: false,
      errors: [
        "src/sections/custom/X.tsx:1:25 Unexpected use of 'fetch'. fetch is banned in custom sections (no network or eval APIs) (no-restricted-globals)",
      ],
    });
  });

  it('a failure with unparseable output still fails with the tail of the output', async () => {
    outputs([124, 'boom\n[timed out after 120000 ms]'], [0, '']);
    const r = await runChecks(ctx, args);
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/^tsc exited with 124:[\s\S]*timed out/);
  });

  it('refuses a slug that is not the project', async () => {
    await expect(runChecks(ctx, { ...args, slug: 'other', dir: 'other' })).rejects.toThrow();
    expect(fake.runOneShot).not.toHaveBeenCalled();
  });

  it('passes the run signal to the build slot and stops once it aborts', async () => {
    const ac = new AbortController();
    fake.runOneShot.mockImplementation(async () => {
      ac.abort(new Error('run cancelled'));
      return { exitCode: 124, output: '' };
    });
    await expect(runChecks(ctx, { ...args, signal: ac.signal })).rejects.toThrow('run cancelled');
    expect(fake.runOneShot).toHaveBeenCalledTimes(1);
    expect(fake.runOneShot.mock.calls[0]![0]).toMatchObject({ signal: ac.signal });
  });
});

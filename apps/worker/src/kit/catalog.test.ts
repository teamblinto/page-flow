import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { loadCatalog, runtimeImage, validateProps } from './catalog.js';

vi.mock('../env.js', () => ({
  env: {
    KITS_DIR: fileURLToPath(new URL('./test-kits', import.meta.url)),
    LP_RUNTIME_IMAGE: 'lp-runtime',
  },
}));

describe('loadCatalog', () => {
  it('loads and caches a catalogue per version', async () => {
    const c = await loadCatalog('0.0.0-fixture');
    expect(c.components.map((x) => x.name)).toEqual(['Hero']);
    expect(await loadCatalog('0.0.0-fixture')).toBe(c);
  });

  it.each(['latest', '../x', '', '1.2', 'v1.0.0'])('rejects the invalid version %j', async (v) => {
    await expect(loadCatalog(v)).rejects.toThrow(/invalid kit version/);
  });

  it('rejects a version with no kit directory, naming it', async () => {
    await expect(loadCatalog('1.2.3')).rejects.toThrow(/kit version 1\.2\.3 is not installed/);
  });

  it('rejects a catalogue whose kitVersion does not match its directory', async () => {
    await expect(loadCatalog('9.9.9')).rejects.toThrow(/9\.9\.9.*0\.0\.0-fixture/);
  });
});

describe('runtimeImage', () => {
  it('is the tagless repository tagged with the kit version', async () => {
    expect(await runtimeImage('0.0.0-fixture')).toBe('lp-runtime:0.0.0-fixture');
  });

  it('rejects an unknown version', async () => {
    await expect(runtimeImage('latest')).rejects.toThrow(/invalid kit version/);
  });
});

describe('validateProps', () => {
  it('accepts valid props', async () => {
    const c = await loadCatalog('0.0.0-fixture');
    expect(validateProps(c, 'Hero', { headline: 'Spring sale' })).toEqual({ ok: true });
  });

  it('rejects an unknown component', async () => {
    const c = await loadCatalog('0.0.0-fixture');
    expect(validateProps(c, 'Nope', {})).toEqual({
      ok: false,
      errors: ['unknown component: Nope'],
    });
  });

  it('rejects an over-length headline', async () => {
    const c = await loadCatalog('0.0.0-fixture');
    const r = validateProps(c, 'Hero', { headline: 'x'.repeat(81) });
    expect(r).toEqual({ ok: false, errors: [expect.stringMatching(/^headline: Too big/)] });
  });

  it('lists one error per failing path', async () => {
    const c = await loadCatalog('0.0.0-fixture');
    const r = validateProps(c, 'Hero', { headline: 'x'.repeat(81), ctaLabel: 5, extra: true });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toHaveLength(3);
    expect(r.errors[0]).toMatch(/^headline: /);
    expect(r.errors[1]).toMatch(/^ctaLabel: /);
    expect(r.errors[2]).toMatch(/^\(root\): Unrecognized key/);
  });
});

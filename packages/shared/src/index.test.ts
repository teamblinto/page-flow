import { describe, expect, it } from 'vitest';
import {
  SLUG_REGEX,
  assetRefs,
  hashToken,
  newOpaqueToken,
  parsePreviewHost,
  runEventSchema,
  signPreviewToken,
  verifyPreviewToken,
  workspaceResetPayloadSchema,
} from './index.js';

describe('SLUG_REGEX', () => {
  it.each(['a', 'acme', 'acme-spring-2026', 'a1-b2', 'x'.repeat(40)])('accepts %s', (s) => {
    expect(SLUG_REGEX.test(s)).toBe(true);
  });
  it.each(['', '-a', 'a-', 'a--b', 'Acme', 'a_b', 'a.b', 'x'.repeat(41)])('rejects %j', (s) => {
    expect(SLUG_REGEX.test(s)).toBe(false);
  });
});

describe('parsePreviewHost', () => {
  const root = 'example.com';
  it('parses dev hosts', () => {
    expect(parsePreviewHost('acme.dev.example.com', root)).toEqual({ kind: 'dev', slug: 'acme' });
  });
  it('parses preview hosts with and without version', () => {
    expect(parsePreviewHost('acme.preview.example.com', root)).toEqual({
      kind: 'preview',
      slug: 'acme',
      version: null,
    });
    expect(parsePreviewHost('acme-lp--v42.preview.example.com', root)).toEqual({
      kind: 'preview',
      slug: 'acme-lp',
      version: 42,
    });
  });
  it('strips port and ignores case', () => {
    expect(parsePreviewHost('ACME.Preview.Example.com:8080', 'EXAMPLE.com')).toEqual({
      kind: 'preview',
      slug: 'acme',
      version: null,
    });
  });
  it.each([
    'example.com',
    'app.example.com',
    'preview.example.com',
    '.preview.example.com',
    'a.b.preview.example.com',
    'acme.preview.other.com',
    'acme.preview.example.com.evil.com',
    'acme--v0.preview.example.com',
    'acme--vx.preview.example.com',
    'acme--v42.dev.example.com',
    'bad_slug.dev.example.com',
  ])('rejects %s', (h) => {
    expect(parsePreviewHost(h, root)).toBeNull();
  });
});

describe('preview tokens', () => {
  const secret = 'test-secret';
  const now = 1_800_000_000;
  const payload = { slug: 'acme', sub: 'user-1', exp: now + 300 };

  it('round-trips', () => {
    expect(verifyPreviewToken(signPreviewToken(payload, secret), secret, now)).toEqual(payload);
  });
  it('rejects a wrong secret', () => {
    expect(verifyPreviewToken(signPreviewToken(payload, secret), 'other', now)).toBeNull();
  });
  it('rejects a tampered body or signature', () => {
    const [body, sig] = signPreviewToken(payload, secret).split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify({ ...payload, slug: 'other' })).toString('base64url');
    expect(verifyPreviewToken(`${forged}.${sig}`, secret, now)).toBeNull();
    expect(verifyPreviewToken(`${body}.${sig.slice(0, -2)}AA`, secret, now)).toBeNull();
    expect(verifyPreviewToken(`${body}.${sig}.x`, secret, now)).toBeNull();
    expect(verifyPreviewToken('garbage', secret, now)).toBeNull();
  });
  it('rejects expired tokens', () => {
    const token = signPreviewToken(payload, secret);
    expect(verifyPreviewToken(token, secret, payload.exp)).toBeNull();
    expect(verifyPreviewToken(token, secret, payload.exp - 1)).toEqual(payload);
  });
});

describe('misc', () => {
  it('hashes and generates tokens', () => {
    expect(hashToken('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    const t = newOpaqueToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newOpaqueToken()).not.toBe(t);
  });
  it('validates run events', () => {
    expect(runEventSchema.safeParse({ type: 'done' }).success).toBe(true);
    expect(runEventSchema.safeParse({ type: 'status', status: 'nope' }).success).toBe(false);
  });
});

describe('workspaceResetPayloadSchema', () => {
  it('requires a uuid projectId', () => {
    const projectId = '6f1c2b1e-8a4d-4c3b-9f2e-1a2b3c4d5e6f';
    expect(workspaceResetPayloadSchema.parse({ projectId })).toEqual({ projectId });
    expect(workspaceResetPayloadSchema.safeParse({ projectId: '../x' }).success).toBe(false);
  });
});

describe('assetRefs (D24)', () => {
  const h = 'a'.repeat(64);
  it('finds /assets/<sha>.<ext> references once each', () => {
    expect(
      assetRefs(`<img src="/assets/${h}.png"/> url(/assets/${h}.png) public/assets/${h}.webp`),
    ).toEqual([
      { hash: h, ext: 'png' },
      { hash: h, ext: 'webp' },
    ]);
  });
  it.each([
    `/assets/${h}.svg`,
    `/assets/${h}a.png`,
    `/assets/${h}.pngx`,
    `/assets/${h.toUpperCase()}.png`,
  ])('ignores %s', (t) => expect(assetRefs(t)).toEqual([]));
});

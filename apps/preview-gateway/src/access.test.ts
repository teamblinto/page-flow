import { describe, expect, it } from 'vitest';
import { signPreviewToken, verifyPreviewToken } from '@page-flow/shared';
import {
  checkAccess,
  cookieGrantsAccess,
  parseCookies,
  stripAccessParams,
  stripPreviewCookie,
  type AccessDeps,
} from './access.js';

const secret = 'x'.repeat(32);
const now = 1_800_000_000;
const tok = (slug: string, sub: string, exp = now + 300) =>
  signPreviewToken({ slug, sub, exp }, secret);
const dev = { kind: 'dev', slug: 'acme' } as const;
const preview = { kind: 'preview', slug: 'acme', version: null } as const;

function deps(over: Partial<AccessDeps> = {}): AccessDeps {
  return {
    secret,
    appUrl: 'https://app.example.com',
    nowSec: now,
    findProject: async () => ({ id: 'p1', previewPublic: false }),
    findShareLink: async () => null,
    shareLinkActive: async () => true,
    ...over,
  };
}
const url = (s: string) => new URL(s, 'http://gw');
const cookieValue = (setCookie: string) =>
  setCookie.split(';')[0]!.slice('__Host-pf_preview='.length);

describe('parseCookies', () => {
  it('parses, trims, decodes and keeps the first duplicate', () => {
    expect(parseCookies(' a=1; b="x%20y"; a=2; junk; =v')).toEqual({ a: '1', b: 'x y' });
    expect(parseCookies(undefined)).toEqual({});
  });
  it('strips only our cookie', () => {
    expect(stripPreviewCookie('a=1; __Host-pf_preview=t; b=2')).toBe('a=1; b=2');
    expect(stripPreviewCookie('__Host-pf_preview=t')).toBeUndefined();
  });
});

describe('cookieGrantsAccess', () => {
  it('accepts a matching team token on both host kinds', () => {
    expect(cookieGrantsAccess(tok('acme', 'u1'), dev, secret, now)).not.toBeNull();
    expect(cookieGrantsAccess(tok('acme', 'u1'), preview, secret, now)).not.toBeNull();
  });
  it('rejects other slugs, expired and forged tokens', () => {
    expect(cookieGrantsAccess(tok('other', 'u1'), preview, secret, now)).toBeNull();
    expect(cookieGrantsAccess(tok('acme', 'u1', now - 1), preview, secret, now)).toBeNull();
    const forged = signPreviewToken({ slug: 'acme', sub: 'u1', exp: now + 9 }, 'y'.repeat(32));
    expect(cookieGrantsAccess(forged, preview, secret, now)).toBeNull();
  });
  it('never lets a share-link cookie onto a dev host', () => {
    expect(cookieGrantsAccess(tok('acme', 'share:l1'), preview, secret, now)).not.toBeNull();
    expect(cookieGrantsAccess(tok('acme', 'share:l1'), dev, secret, now)).toBeNull();
  });
});

describe('checkAccess', () => {
  it('redirects to preview-auth without a cookie, stripping access params from path', async () => {
    const r = await checkAccess(
      preview,
      'acme.preview.example.com',
      url('/a?x=1&pf_share=bad'),
      undefined,
      deps(),
    );
    expect(r.action).toBe('redirect');
    const loc = new URL((r as { location: string }).location);
    expect(loc.origin + loc.pathname).toBe('https://app.example.com/api/preview-auth');
    expect(loc.searchParams.get('host')).toBe('acme.preview.example.com');
    expect(loc.searchParams.get('path')).toBe('/a?x=1');
  });

  it('exchanges a valid pf_token for a 12h cookie and strips the param', async () => {
    const r = await checkAccess(
      dev,
      'h',
      url(`/p?pf_token=${tok('acme', 'u1')}&q=2`),
      undefined,
      deps(),
    );
    expect(r).toMatchObject({ action: 'redirect', location: '/p?q=2' });
    const setCookie = (r as { setCookie: string }).setCookie;
    expect(setCookie).toMatch(
      /^__Host-pf_preview=[^;]+; Max-Age=43200; Path=\/; Secure; HttpOnly; SameSite=None$/,
    );
    expect(verifyPreviewToken(cookieValue(setCookie), secret, now)).toEqual({
      slug: 'acme',
      sub: 'u1',
      exp: now + 43200,
    });
  });

  it('ignores a pf_token for another slug', async () => {
    const r = await checkAccess(
      dev,
      'h',
      url(`/?pf_token=${tok('other', 'u1')}`),
      undefined,
      deps(),
    );
    expect((r as { location: string }).location).toContain('/api/preview-auth');
  });

  it('exchanges a share token on preview hosts, capping cookie life at link expiry', async () => {
    const d = deps({
      findShareLink: async () => ({ id: 'l1', expiresAt: new Date((now + 600) * 1000) }),
    });
    const r = await checkAccess(preview, 'h', url('/?pf_share=abc'), undefined, d);
    expect(r).toMatchObject({ action: 'redirect', location: '/' });
    const setCookie = (r as { setCookie: string }).setCookie;
    expect(setCookie).toContain('Max-Age=600;');
    expect(verifyPreviewToken(cookieValue(setCookie), secret, now)?.sub).toBe('share:l1');
  });

  it('does not accept share tokens on dev hosts', async () => {
    const d = deps({
      findShareLink: async () => ({ id: 'l1', expiresAt: new Date((now + 600) * 1000) }),
    });
    const r = await checkAccess(dev, 'h', url('/?pf_share=abc'), undefined, d);
    expect((r as { location: string }).location).toContain('/api/preview-auth');
  });

  it('allows a valid cookie, but not a revoked share-link cookie', async () => {
    const team = `__Host-pf_preview=${tok('acme', 'u1')}`;
    expect(await checkAccess(preview, 'h', url('/'), team, deps())).toEqual({ action: 'allow' });
    const share = `__Host-pf_preview=${tok('acme', 'share:l1')}`;
    expect(await checkAccess(preview, 'h', url('/'), share, deps())).toEqual({ action: 'allow' });
    const revoked = await checkAccess(
      preview,
      'h',
      url('/'),
      share,
      deps({ shareLinkActive: async () => false }),
    );
    expect(revoked.action).toBe('redirect');
  });

  it('allows public previews but never public dev hosts', async () => {
    const d = deps({ findProject: async () => ({ id: 'p1', previewPublic: true }) });
    expect(await checkAccess(preview, 'h', url('/'), undefined, d)).toEqual({ action: 'allow' });
    expect((await checkAccess(dev, 'h', url('/'), undefined, d)).action).toBe('redirect');
  });
});

describe('stripAccessParams', () => {
  it('drops the access params and keeps the rest', () => {
    expect(stripAccessParams(url('/a/b?pf_share=x&pf_token=y&q=1'))).toBe('/a/b?q=1');
  });

  // P10.7 F7: a Location of '//evil.com' is another host.
  it('collapses a leading run of slashes', () => {
    const u = new URL('http://gw/');
    u.pathname = '//evil.com';
    u.search = '?pf_share=x';
    expect(stripAccessParams(u)).toBe('/evil.com');
  });
});

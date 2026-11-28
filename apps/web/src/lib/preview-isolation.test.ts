// P10.2: the builder frames previews only from their own origin, sandboxed, and is never framed itself.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import nextConfig from '../../next.config';

const APP_URL = 'https://app.example.com';
vi.mock('./env', () => ({
  env: () => ({
    APP_URL,
    ROOT_DOMAIN: 'example.com',
    PREVIEW_TOKEN_SECRET: 'p'.repeat(40),
  }),
}));
const getSession = vi.hoisted(() =>
  vi.fn(async () => ({ user: { id: 'u1', email: 'a@example.com' } })),
);
vi.mock('./auth', () => ({ getSession }));
const slugRow = vi.hoisted(() => ({ slug: 'acme' }));
vi.mock('./db', () => {
  const chain = { select: () => chain, from: () => chain, where: async () => [slugRow] };
  return { getDb: () => chain };
});
vi.mock('./queue', () => ({ enqueue: vi.fn(async () => undefined) }));
const devSlot = vi.hoisted(() => ({ status: 'dev' as 'dev' | 'built' }));
vi.mock('@page-flow/db', async (orig) => ({
  ...(await orig<typeof import('@page-flow/db')>()),
  requestDevSlot: vi.fn(async () => new Date(1000)),
  readDevSlot: vi.fn(async () => ({ status: devSlot.status, at: new Date(2000) })),
  assertProjectAccess: vi.fn(async () => 'viewer'),
  getProjectRole: vi.fn(async () => 'viewer'),
}));

const WEB_SRC = path.join(import.meta.dirname, '..');
const workspace = readFileSync(path.join(WEB_SRC, 'app/projects/[id]/workspace.tsx'), 'utf8');
const PROJECT = '00000000-0000-4000-8000-000000000001';

describe('builder iframe (P10.2)', () => {
  const iframes = [...workspace.matchAll(/<iframe\b[^>]*>/gs)].map((m) => m[0]);

  it('is the only iframe in the UI and has a sandbox attribute', () => {
    const files = (readdirSync(path.join(WEB_SRC, 'app'), { recursive: true }) as string[])
      .concat(
        (readdirSync(path.join(WEB_SRC, 'components'), { recursive: true }) as string[]).map(
          (f) => `../components/${f}`,
        ),
      )
      .filter((f) => f.endsWith('.tsx'));
    const withIframe = files.filter((f) =>
      /<iframe\b/.test(readFileSync(path.join(WEB_SRC, 'app', f), 'utf8')),
    );
    expect(withIframe.map((f) => f.replaceAll('\\', '/'))).toEqual(['projects/[id]/workspace.tsx']);
    expect(iframes).toHaveLength(1);
    expect(iframes[0]).toMatch(/\ssandbox="[^"]*"/);
  });

  it('grants nothing beyond scripts, its own origin and forms', () => {
    const tokens = /\ssandbox="([^"]*)"/.exec(iframes[0]!)![1]!.split(/\s+/).filter(Boolean);
    // allow-same-origin is safe only because the frame never renders a builder-origin document:
    // the preview has its own origin, and every builder response sends frame-ancestors 'none'.
    expect(new Set(tokens)).toEqual(new Set(['allow-scripts', 'allow-same-origin', 'allow-forms']));
    for (const t of tokens) expect(t).not.toMatch(/top-navigation|popups|modals|downloads/);
  });

  it('loads only the URL the sandbox session route returns', () => {
    expect(iframes[0]).toMatch(/\ssrc=\{iframeSrc\}/);
    const sets = [...workspace.matchAll(/setIframeSrc\(([^)]*)\)/g)].map((m) => m[1]);
    expect(sets).toEqual(['authUrl']);
    expect(workspace).toMatch(
      /const \{ mode, authUrl \} = await post<[^>]*>\(\s*`\/api\/projects\/\$\{projectId\}\/sandbox\/session`/,
    );
  });

  it('the session route points it at the dev host, via preview-auth', async () => {
    devSlot.status = 'dev';
    const { POST } = await import('../app/api/projects/[id]/sandbox/session/route');
    const res = await POST(
      new Request(`${APP_URL}/api/projects/${PROJECT}/sandbox/session`, {
        method: 'POST',
        headers: { origin: APP_URL, 'content-type': 'application/json' },
        body: '{}',
      }),
      { params: Promise.resolve({ id: PROJECT }) },
    );
    const { iframeUrl, authUrl } = (await res.json()) as { iframeUrl: string; authUrl: string };
    expect(new URL(iframeUrl).origin).toBe('https://acme.dev.example.com');
    const auth = new URL(authUrl);
    expect(auth.origin + auth.pathname).toBe(`${APP_URL}/api/preview-auth`);
    expect(auth.searchParams.get('host')).toBe('acme.dev.example.com');
  });

  it('with every dev slot busy the session route points it at the built preview (D26)', async () => {
    devSlot.status = 'built';
    const { POST } = await import('../app/api/projects/[id]/sandbox/session/route');
    const res = await POST(
      new Request(`${APP_URL}/api/projects/${PROJECT}/sandbox/session`, {
        method: 'POST',
        headers: { origin: APP_URL, 'content-type': 'application/json' },
        body: '{}',
      }),
      { params: Promise.resolve({ id: PROJECT }) },
    );
    const body = (await res.json()) as { mode: string; iframeUrl: string; authUrl: string };
    expect(body.mode).toBe('built');
    expect(new URL(body.iframeUrl).origin).toBe('https://acme.preview.example.com');
    expect(new URL(body.authUrl).searchParams.get('host')).toBe('acme.preview.example.com');
  });

  it.each([
    ['the dev host', 'acme.dev.example.com', '/', 'https://acme.dev.example.com/'],
    [
      'a versioned preview host',
      'acme--v3.preview.example.com',
      '/x',
      'https://acme--v3.preview.example.com/x',
    ],
  ])('preview-auth redirects the frame to %s only', async (_l, host, p, expected) => {
    const { GET } = await import('../app/api/preview-auth/route');
    const res = await GET(
      new Request(`${APP_URL}/api/preview-auth?host=${host}&path=${encodeURIComponent(p)}`),
      { params: Promise.resolve({}) },
    );
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe(expected);
  });

  it.each([
    ['the builder itself', 'app.example.com', '/', 400],
    ['an outside host', 'evil.net', '/', 400],
    ['a path that escapes the host', 'acme.dev.example.com', '//evil.net/x', 400],
  ])('preview-auth refuses %s', async (_l, host, p, status) => {
    const { GET } = await import('../app/api/preview-auth/route');
    const res = await GET(
      new Request(`${APP_URL}/api/preview-auth?host=${host}&path=${encodeURIComponent(p)}`),
      { params: Promise.resolve({}) },
    );
    expect(res.status).toBe(status);
    expect(res.headers.get('location')).toBeNull();
  });

  it("every builder response sends frame-ancestors 'none', so no builder page renders in the frame", async () => {
    const rules = await nextConfig.headers!();
    const all = rules.find((r) => r.source === '/:path*');
    expect(all).toBeDefined();
    const h = Object.fromEntries(all!.headers.map((x) => [x.key.toLowerCase(), x.value]));
    expect(h['content-security-policy']).toMatch(/frame-ancestors 'none'/);
    expect(h['x-frame-options']).toBe('DENY');
  });
});

// No postMessage bridge exists yet (P13.5 adds the editor bridge). This trips as soon as one
// appears without an origin check, or posts to '*'.
describe('postMessage (P10.2, P13.5)', () => {
  const sources = (readdirSync(WEB_SRC, { recursive: true }) as string[])
    .map((f) => f.replaceAll('\\', '/'))
    .filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f))
    .map((f) => ({ f, src: readFileSync(path.join(WEB_SRC, f), 'utf8') }));

  it('every window message listener checks event.origin', () => {
    const listeners = sources.filter(
      (s) =>
        /addEventListener\(\s*['"]message['"]|\bonmessage\s*=/.test(s.src) &&
        /\bwindow\b/.test(s.src),
    );
    for (const { f, src } of listeners)
      expect([f, /\.origin\s*(!==|===)/.test(src)]).toEqual([f, true]);
  });

  it('no postMessage targets "*"', () => {
    for (const { f, src } of sources) {
      expect([f, /postMessage\([^)]*['"]\*['"]\s*\)/.test(src)]).toEqual([f, false]);
    }
  });

  it('the scan recognises a listener without a check', () => {
    const bad = "window.addEventListener('message', (e) => apply(e.data));";
    expect(/addEventListener\(\s*['"]message['"]/.test(bad)).toBe(true);
    expect(bad).not.toMatch(/\.origin\s*(!==|===)/);
  });
});

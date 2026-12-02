// P10.2: every dev, preview and share-link response carries the gateway's CSP and noindex.
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PREVIEW_COOKIE, signPreviewToken } from '@page-flow/shared';
import { createGateway, devCsp, previewCsp } from './server.js';

const APP = 'https://app.example.com';
const ROOT = 'example.com';
const secret = 's'.repeat(32);
const LINK_ID = '00000000-0000-4000-8000-0000000000aa';

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

function get(
  port: number,
  host: string,
  p: string,
  opts: { method?: string; cookie?: string } = {},
) {
  return new Promise<Res>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: p,
        method: opts.method ?? 'GET',
        headers: { host, ...(opts.cookie ? { cookie: opts.cookie } : {}) },
      },
      (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const listen = (s: Server) =>
  new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
const cookie = (slug: string, sub: string) =>
  `${PREVIEW_COOKIE}=${signPreviewToken({ slug, sub, exp: Math.floor(Date.now() / 1000) + 600 }, secret)}`;

describe('gateway security headers', () => {
  let dir = '';
  let upstream: Server;
  let gateway: Server;
  let port = 0;
  let upstreamPort = 0;
  let upstreamUp = true;
  let upstreamHost: string | undefined;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'pf-gw-'));
    for (const slug of ['acme', 'open']) {
      await mkdir(path.join(dir, slug, '1'), { recursive: true });
      await writeFile(path.join(dir, slug, '1', 'index.html'), '<!doctype html><p>v1</p>');
      await symlink('1', path.join(dir, slug, 'current'));
    }
    // A hostile dev server that tries to loosen every header we set.
    upstream = createServer((req, res) => {
      upstreamHost = req.headers.host;
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Content-Security-Policy': "default-src * 'unsafe-inline'; frame-ancestors *",
        'X-Robots-Tag': 'all',
      });
      res.end('<p>vite</p>');
    });
    upstreamPort = await listen(upstream);
    gateway = createGateway({
      rootDomain: ROOT,
      appUrl: APP,
      previewsDir: dir,
      devUpstream: () => `http://127.0.0.1:${upstreamUp ? upstreamPort : 1}`,
      deps: {
        secret,
        appUrl: APP,
        findProject: async (slug) => ({ id: 'p', previewPublic: slug === 'open' }),
        findShareLink: async (_slug, token) =>
          token === 'good' ? { id: LINK_ID, expiresAt: new Date(Date.now() + 3_600_000) } : null,
        shareLinkActive: async () => true,
      },
    });
    port = await listen(gateway);
  });

  afterAll(async () => {
    gateway.close();
    upstream.close();
    await rm(dir, { recursive: true, force: true });
  });

  const DEV = devCsp('acme', ROOT, APP);
  const PREVIEW = previewCsp(APP);

  it('both policies allow framing only by the builder', () => {
    for (const csp of [DEV, PREVIEW]) {
      expect(csp).toContain(`frame-ancestors ${APP}`);
      expect(csp).not.toMatch(/frame-ancestors[^;]*\*/);
      expect(csp).toMatch(/default-src 'self'/);
    }
    expect(PREVIEW).not.toContain('unsafe-eval');
    expect(PREVIEW).toMatch(/script-src 'self'(;|$)/);
  });

  it('sends Vite a localhost Host while keeping dev headers', async () => {
    const r = await get(port, 'acme.dev.example.com', '/', { cookie: cookie('acme', 'u1') });
    expect(r.status).toBe(200);
    expect(upstreamHost).toBe('localhost:5173');
    expect(r.headers['content-security-policy']).toBe(DEV);
  });

  const cases: [string, () => Promise<Res>, number, string][] = [
    ['dev without a cookie (redirect)', () => get(port, 'acme.dev.example.com', '/'), 302, DEV],
    [
      'dev proxied page (hostile upstream headers)',
      () => get(port, 'acme.dev.example.com', '/', { cookie: cookie('acme', 'u1') }),
      200,
      DEV,
    ],
    [
      'dev with the container stopped',
      async () => {
        upstreamUp = false;
        try {
          return await get(port, 'acme.dev.example.com', '/', { cookie: cookie('acme', 'u1') });
        } finally {
          upstreamUp = true;
        }
      },
      503,
      DEV,
    ],
    [
      'private preview without a cookie',
      () => get(port, 'acme.preview.example.com', '/'),
      302,
      PREVIEW,
    ],
    [
      'preview page for a team member',
      () => get(port, 'acme.preview.example.com', '/', { cookie: cookie('acme', 'u1') }),
      200,
      PREVIEW,
    ],
    [
      'versioned preview page',
      () => get(port, 'acme--v1.preview.example.com', '/', { cookie: cookie('acme', 'u1') }),
      200,
      PREVIEW,
    ],
    ['public preview page', () => get(port, 'open.preview.example.com', '/'), 200, PREVIEW],
    [
      'share link exchange',
      () => get(port, 'acme.preview.example.com', '/?pf_share=good'),
      302,
      PREVIEW,
    ],
    [
      'page opened through a share-link cookie',
      () =>
        get(port, 'acme.preview.example.com', '/', { cookie: cookie('acme', `share:${LINK_ID}`) }),
      200,
      PREVIEW,
    ],
    [
      'missing preview file',
      () => get(port, 'acme.preview.example.com', '/nope.js', { cookie: cookie('acme', 'u1') }),
      404,
      PREVIEW,
    ],
    [
      'write to a preview host',
      () => get(port, 'acme.preview.example.com', '/', { method: 'POST' }),
      405,
      PREVIEW,
    ],
  ];

  it.each(cases)('%s: CSP and noindex are set', async (_label, send, status, csp) => {
    const res = await send();
    expect(res.status).toBe(status);
    expect(res.headers['content-security-policy']).toBe(csp);
    expect(res.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('unknown hosts still get noindex', async () => {
    const res = await get(port, 'evil.example.net', '/');
    expect(res.status).toBe(404);
    expect(res.headers['x-robots-tag']).toBe('noindex, nofollow');
  });
});

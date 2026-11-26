import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import { parsePreviewHost, PREVIEW_COOKIE } from '@page-flow/shared';
import {
  checkAccess,
  cookieGrantsAccess,
  parseCookies,
  type AccessDeps,
  type Target,
} from './access.js';
import { createDevProxy, devTarget } from './proxy.js';
import { sendHtml, serveStatic } from './static.js';

export type GatewayConfig = {
  rootDomain: string;
  /** Origin of the builder; the only page allowed to frame a preview. */
  appUrl: string;
  previewsDir: string;
  deps: AccessDeps;
  /** Upstream of a dev host; tests point it at a local server. */
  devUpstream?: (slug: string) => string;
};

export const BASE_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

export function previewCsp(appUrl: string): string {
  return [
    "default-src 'self'",
    "img-src 'self' data: blob:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "connect-src 'self'",
    `frame-ancestors ${appUrl}`,
  ].join('; ');
}

// Vite dev needs inline/eval scripts and the HMR WebSocket back to this same host.
export function devCsp(slug: string, rootDomain: string, appUrl: string): string {
  const host = `${slug}.dev.${rootDomain}`;
  return [
    "default-src 'self'",
    "img-src 'self' data: blob: https:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
    `connect-src 'self' wss://${host} ws://${host}`,
    `frame-ancestors ${appUrl}`,
  ].join('; ');
}

/** The HTTP server for `*.dev.` and `*.preview.` hosts: access checks, static previews, dev proxy. */
export function createGateway(cfg: GatewayConfig): Server {
  const securityHeaders = (target: Target): Record<string, string> => ({
    ...BASE_HEADERS,
    'Content-Security-Policy':
      target.kind === 'dev'
        ? devCsp(target.slug, cfg.rootDomain, cfg.appUrl)
        : previewCsp(cfg.appUrl),
  });
  const targetOf = (req: IncomingMessage): Target | null =>
    parsePreviewHost(req.headers.host ?? '', cfg.rootDomain);

  const proxy = createDevProxy((req) => {
    const t = targetOf(req);
    return t ? securityHeaders(t) : BASE_HEADERS;
  }, cfg.devUpstream ?? devTarget);

  const buildRoot = (target: Extract<Target, { kind: 'preview' }>): string =>
    path.join(
      cfg.previewsDir,
      target.slug,
      target.version === null ? 'current' : String(target.version),
    );

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    for (const [k, v] of Object.entries(BASE_HEADERS)) res.setHeader(k, v);
    const url = new URL(req.url ?? '/', 'http://gateway.invalid');
    const head = req.method === 'HEAD';

    if (url.pathname === '/healthz') {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      return void res.end(head ? undefined : 'ok');
    }

    const target = targetOf(req);
    if (!target)
      return sendHtml(
        res,
        404,
        '<!doctype html><title>Not found</title><p>Unknown host.</p>',
        head,
      );
    for (const [k, v] of Object.entries(securityHeaders(target))) res.setHeader(k, v);

    if (target.kind === 'preview' && req.method !== 'GET' && !head) {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
      return void res.end('Method not allowed');
    }

    const access = await checkAccess(
      target,
      req.headers.host ?? '',
      url,
      req.headers.cookie,
      cfg.deps,
    );
    if (access.action === 'redirect') {
      if (access.setCookie) res.setHeader('Set-Cookie', access.setCookie);
      res.writeHead(302, { Location: access.location, 'Cache-Control': 'no-store' });
      return void res.end();
    }

    if (target.kind === 'dev') return proxy.web(req, res, target.slug);
    return serveStatic(req, res, buildRoot(target), url.pathname);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      console.error('request failed', req.headers.host, req.url, err);
      if (!res.headersSent)
        sendHtml(
          res,
          500,
          '<!doctype html><title>Error</title><p>Something went wrong.</p>',
          false,
        );
      else res.destroy();
    });
  });

  // HMR WebSocket: dev hosts only, team cookie required (no redirects possible on an upgrade).
  server.on('upgrade', (req: IncomingMessage, socket, head: Buffer) => {
    const target = targetOf(req);
    const token = parseCookies(req.headers.cookie)[PREVIEW_COOKIE];
    if (target?.kind !== 'dev' || !cookieGrantsAccess(token, target, cfg.deps.secret)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    socket.on('error', () => socket.destroy());
    proxy.ws(req, socket, head, target.slug);
  });

  return server;
}

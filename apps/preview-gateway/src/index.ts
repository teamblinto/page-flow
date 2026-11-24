import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { createDb } from '@page-flow/db';
import { parsePreviewHost, PREVIEW_COOKIE } from '@page-flow/shared';
import {
  checkAccess,
  cookieGrantsAccess,
  parseCookies,
  type AccessDeps,
  type Target,
} from './access.js';
import { createLookups } from './db.js';
import { env } from './env.js';
import { createDevProxy } from './proxy.js';
import { sendHtml, serveStatic } from './static.js';

const { db, pool } = createDb(env.DATABASE_URL);
const deps: AccessDeps = {
  secret: env.PREVIEW_TOKEN_SECRET,
  appUrl: env.APP_URL,
  ...createLookups(db),
};

const BASE_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const PREVIEW_CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  `frame-ancestors ${env.APP_URL}`,
].join('; ');

// Vite dev needs inline/eval scripts and the HMR WebSocket back to this same host.
function devCsp(slug: string): string {
  const host = `${slug}.dev.${env.ROOT_DOMAIN}`;
  return [
    "default-src 'self'",
    "img-src 'self' data: blob: https:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
    `connect-src 'self' wss://${host} ws://${host}`,
    `frame-ancestors ${env.APP_URL}`,
  ].join('; ');
}

function securityHeaders(target: Target): Record<string, string> {
  return {
    ...BASE_HEADERS,
    'Content-Security-Policy': target.kind === 'dev' ? devCsp(target.slug) : PREVIEW_CSP,
  };
}

function targetOf(req: IncomingMessage): Target | null {
  return parsePreviewHost(req.headers.host ?? '', env.ROOT_DOMAIN);
}

const proxy = createDevProxy((req) => {
  const t = targetOf(req);
  return t ? securityHeaders(t) : BASE_HEADERS;
});

function buildRoot(target: Extract<Target, { kind: 'preview' }>): string {
  return path.join(
    env.PREVIEWS_DIR,
    target.slug,
    target.version === null ? 'current' : String(target.version),
  );
}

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
    return sendHtml(res, 404, '<!doctype html><title>Not found</title><p>Unknown host.</p>', head);
  for (const [k, v] of Object.entries(securityHeaders(target))) res.setHeader(k, v);

  if (target.kind === 'preview' && req.method !== 'GET' && !head) {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
    return void res.end('Method not allowed');
  }

  const access = await checkAccess(target, req.headers.host ?? '', url, req.headers.cookie, deps);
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
      sendHtml(res, 500, '<!doctype html><title>Error</title><p>Something went wrong.</p>', false);
    else res.destroy();
  });
});

// HMR WebSocket: dev hosts only, team cookie required (no redirects possible on an upgrade).
server.on('upgrade', (req: IncomingMessage, socket, head: Buffer) => {
  const target = targetOf(req);
  const token = parseCookies(req.headers.cookie)[PREVIEW_COOKIE];
  if (target?.kind !== 'dev' || !cookieGrantsAccess(token, target, env.PREVIEW_TOKEN_SECRET)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  socket.on('error', () => socket.destroy());
  proxy.ws(req, socket, head, target.slug);
});

server.listen(env.PORT, () => console.log(`preview-gateway listening on :${env.PORT}`));

function shutdown() {
  console.log('shutting down');
  server.close(() => void pool.end().finally(() => process.exit(0)));
  server.closeIdleConnections();
  // Long-lived HMR sockets would hold close() forever.
  setTimeout(() => process.exit(0), 5_000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

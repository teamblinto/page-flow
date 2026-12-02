import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { createProxyServer } from 'http-proxy-3';
import { stripPreviewCookie } from './access.js';
import { sendHtml } from './static.js';

const STARTING_HTML =
  '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="3"><title>Preview starting</title>' +
  '<body style="font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;color:#444">' +
  '<div><h1 style="font-weight:600">Preview is starting or stopped</h1><p>This page refreshes in a few seconds.</p></div></body>';

const UNREACHABLE = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH']);

export function devTarget(slug: string): string {
  return `http://pf-dev-${slug}:5173`;
}

/**
 * Proxies HTTP and the Vite HMR WebSocket to the project's dev container.
 * `overrideHeaders` are forced onto every upstream response so the dev server cannot weaken our CSP.
 */
export function createDevProxy(
  overrideHeaders: (req: IncomingMessage) => Record<string, string>,
  upstream: (slug: string) => string = devTarget,
) {
  // Vite refuses Hosts outside server.allowedHosts (localhost by default) and project code owns vite.config,
  // so the upstream Host is fixed here. req.headers.host stays real for routing and overrideHeaders, and the
  // HMR client connects back to the page's own origin.
  const proxy = createProxyServer({
    xfwd: true,
    proxyTimeout: 60_000,
    headers: { host: 'localhost:5173' },
  });

  proxy.on('proxyRes', (proxyRes, req) => {
    for (const [k, v] of Object.entries(overrideHeaders(req)))
      proxyRes.headers[k.toLowerCase()] = v;
  });

  proxy.on('error', (err, req, res) => {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    if (!('writeHead' in res)) return void res.destroy();
    if (res.headersSent) return void res.destroy();
    if (UNREACHABLE.has(code)) return sendHtml(res, 503, STARTING_HTML, req.method === 'HEAD');
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad gateway');
  });

  const scrub = (req: IncomingMessage) => {
    const cookie = stripPreviewCookie(req.headers.cookie);
    if (cookie === undefined) delete req.headers.cookie;
    else req.headers.cookie = cookie;
  };

  return {
    web(req: IncomingMessage, res: ServerResponse, slug: string) {
      scrub(req);
      proxy.web(req, res, { target: upstream(slug) });
    },
    ws(req: IncomingMessage, socket: Duplex, head: Buffer, slug: string) {
      scrub(req);
      proxy.ws(req, socket, head, { target: upstream(slug) });
    },
  };
}

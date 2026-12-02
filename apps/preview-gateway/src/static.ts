import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
};

/**
 * Maps a raw URL pathname to an absolute path under `root`, or null if it is malformed or escapes the root.
 * Symlinks are checked separately (realpath) at serve time.
 */
export function resolveSafePath(root: string, rawPathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  // Backslashes are separators on Windows and never legitimate in our URLs.
  if (decoded.includes('\0') || decoded.includes('\\') || !decoded.startsWith('/')) return null;
  if (decoded.split('/').includes('..')) return null;
  const abs = path.resolve(root, '.' + path.posix.normalize(decoded));
  const base = path.resolve(root);
  return abs === base || abs.startsWith(base + path.sep) ? abs : null;
}

function isInside(base: string, p: string): boolean {
  return p === base || p.startsWith(base + path.sep);
}

async function findFile(
  root: string,
  candidate: string,
): Promise<{ file: string; size: number; mtime: Date } | null> {
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return null;
  }
  const tries = [
    candidate,
    path.join(candidate, 'index.html'),
    candidate.replace(/[\\/]+$/, '') + '.html',
  ];
  for (const t of tries) {
    try {
      const real = await realpath(t);
      if (!isInside(realRoot, real)) continue;
      const s = await stat(real);
      if (s.isFile()) return { file: real, size: s.size, mtime: s.mtime };
    } catch {
      continue;
    }
  }
  return null;
}

export function cacheControlFor(pathname: string, file: string): string {
  if (file.endsWith('.html')) return 'no-cache';
  // Vite emits content-hashed files under /assets/.
  if (pathname.startsWith('/assets/')) return 'private, max-age=31536000, immutable'; // previews are access-checked; no shared cache
  return 'public, max-age=0, must-revalidate';
}

const NOT_FOUND_HTML =
  '<!doctype html><meta charset="utf-8"><title>Not found</title>' +
  '<body style="font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;color:#444">' +
  '<div><h1 style="font-weight:600">404</h1><p>This page does not exist.</p></div></body>';

export function sendHtml(res: ServerResponse, status: number, html: string, head: boolean): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(html),
  });
  res.end(head ? undefined : html);
}

export async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
  pathname: string,
): Promise<void> {
  const head = req.method === 'HEAD';
  const candidate = resolveSafePath(root, pathname);
  const found = candidate && (await findFile(root, candidate));
  if (!found) return sendHtml(res, 404, NOT_FOUND_HTML, head);

  const etag = `W/"${found.size.toString(16)}-${found.mtime.getTime().toString(16)}"`;
  res.setHeader(
    'Content-Type',
    TYPES[path.extname(found.file).toLowerCase()] ?? 'application/octet-stream',
  );
  res.setHeader('Cache-Control', cacheControlFor(pathname, found.file));
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', found.mtime.toUTCString());

  const inm = req.headers['if-none-match'];
  const ims = req.headers['if-modified-since'];
  const notModified = inm
    ? inm.split(',').some((t) => t.trim() === etag)
    : ims !== undefined &&
      Math.floor(found.mtime.getTime() / 1000) <= Math.floor(Date.parse(ims) / 1000);
  if (notModified) {
    res.writeHead(304);
    return void res.end();
  }

  res.setHeader('Content-Length', found.size);
  res.writeHead(200);
  if (head) return void res.end();
  // pipeline closes the file if the client disconnects mid-download; pipe() would leak the handle.
  pipeline(createReadStream(found.file), res, () => undefined);
}

// Downloads of Figma render and image-fill URLs (D29c, D29e). Only `https:` URLs on an exact FIGMA_DOWNLOAD_HOSTS
// host, with no userinfo or port; no token and no redirects. Bytes are streamed to a file with a size cap.
import { createHash } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { FIGMA_DOWNLOAD_HOSTS } from '@page-flow/shared';
import { timeoutSignal } from './client.js';

const HOSTS: ReadonlySet<string> = new Set(FIGMA_DOWNLOAD_HOSTS);
const URL_MAX = 2048;

/** The URL when it may be downloaded, else null. */
export function allowedDownloadUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string' || raw.length > URL_MAX) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || !HOSTS.has(u.hostname)) return null;
  if (u.username !== '' || u.password !== '' || u.port !== '') return null;
  // The parser drops a default `:443` and lowercases the host; the raw prefix check refuses both, and any
  // backslash or userinfo trick that normalises into an allowed host.
  if (!raw.startsWith(`https://${u.hostname}/`)) return null;
  return u;
}

export type DownloadResult =
  | { ok: true; sha256: string; size: number }
  | { ok: false; reason: 'status' | 'redirect' | 'too_large' | 'network'; status?: number };

/**
 * Streams `url` into a new file `dest` (mode 0600). On any failure the partial file is removed. Throws only when
 * `signal` (the import's) aborted, so the caller can fail the import instead of skipping one image.
 */
export async function downloadImage(
  url: URL,
  dest: string,
  opts: { fetch: typeof fetch; signal: AbortSignal; timeoutMs: number; maxBytes: number },
): Promise<DownloadResult> {
  const req = timeoutSignal(opts.signal, opts.timeoutMs);
  const fail = async (r: Extract<DownloadResult, { ok: false }>) => {
    await rm(dest, { force: true });
    if (opts.signal.aborted) throw new Error('aborted');
    return r;
  };
  try {
    let res: Response;
    try {
      // No headers at all: the token goes to api.figma.com only.
      res = await opts.fetch(url, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        signal: req.signal,
      });
    } catch {
      return await fail({ ok: false, reason: 'network' });
    }
    if (res.status >= 300 && res.status <= 399) {
      await res.body?.cancel().catch(() => undefined);
      return await fail({ ok: false, reason: 'redirect', status: res.status });
    }
    if (res.status < 200 || res.status > 299 || !res.body) {
      await res.body?.cancel().catch(() => undefined);
      return await fail({ ok: false, reason: 'status', status: res.status });
    }
    const declared = Number(res.headers.get('content-length') ?? NaN);
    if (Number.isFinite(declared) && declared > opts.maxBytes) {
      await res.body.cancel().catch(() => undefined);
      return await fail({ ok: false, reason: 'too_large' });
    }

    const hash = createHash('sha256');
    let size = 0;
    const fh = await open(dest, 'wx', 0o600);
    try {
      const reader = res.body.getReader();
      for (;;) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch {
          await fh.close();
          return await fail({ ok: false, reason: 'network' });
        }
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > opts.maxBytes) {
          await reader.cancel().catch(() => undefined);
          await fh.close();
          return await fail({ ok: false, reason: 'too_large' });
        }
        hash.update(chunk.value);
        await fh.write(chunk.value);
      }
      await fh.close();
    } catch (err) {
      await fh.close().catch(() => undefined);
      throw err;
    }
    return { ok: true, sha256: hash.digest('hex'), size };
  } finally {
    req.clear();
  }
}

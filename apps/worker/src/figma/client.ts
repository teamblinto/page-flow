// The Figma REST client (D29c). Every request goes to FIGMA_API_BASE plus a path built here from validated keys,
// with the token in `X-Figma-Token` only. Bodies are read with a byte cap, JSON-parsed and Zod-validated. Every
// failure is a FigmaFetchError with fixed text; logs carry only the endpoint name, the status and counts.
import type { z } from 'zod';
import { FIGMA_API_BASE, FIGMA_LIMITS } from '@page-flow/shared';
import { FigmaFetchError } from './errors.js';

export type FigmaLimits = { -readonly [K in keyof typeof FIGMA_LIMITS]: number };

/** The subset of pino the fetch uses; tests pass a spy. */
export type FigmaLog = {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
};

export type FigmaEndpoint = 'nodes' | 'renders' | 'image_fills' | 'styles' | 'variables';

export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>;

/** Seconds waited after a 429 whose Retry-After is missing or not a plain number. */
export const DEFAULT_RETRY_AFTER_SEC = 5;

const FILE_KEY_RE = /^[A-Za-z0-9]{10,128}$/;
const NODE_ID_RE = /^\d{1,12}:\d{1,12}$/;

function key(fileKey: string): string {
  if (!FILE_KEY_RE.test(fileKey)) throw new FigmaFetchError('invalid_response');
  return encodeURIComponent(fileKey);
}
function node(nodeId: string): string {
  if (!NODE_ID_RE.test(nodeId)) throw new FigmaFetchError('invalid_response');
  return encodeURIComponent(nodeId);
}

/** The only paths the client requests. */
export const figmaPaths = {
  nodes: (fileKey: string, nodeId: string) =>
    `/v1/files/${key(fileKey)}/nodes?ids=${node(nodeId)}&geometry=paths`,
  renders: (fileKey: string, nodeId: string) =>
    `/v1/images/${key(fileKey)}?ids=${node(nodeId)}&format=png&scale=1`,
  imageFills: (fileKey: string) => `/v1/files/${key(fileKey)}/images`,
  styles: (fileKey: string) => `/v1/files/${key(fileKey)}/styles`,
  variables: (fileKey: string) => `/v1/files/${key(fileKey)}/variables/local`,
};

/** Resolves after `ms`, or rejects as soon as `signal` aborts. */
export const abortableSleep: Sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('aborted'));
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error('aborted'));
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

/**
 * `parent` combined with a timer of `ms`. A plain setTimeout (not AbortSignal.timeout) so the timer is cleared with
 * the request and fake timers can drive it.
 */
export function timeoutSignal(parent: AbortSignal, ms: number) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return { signal: AbortSignal.any([parent, ctrl.signal]), clear: () => clearTimeout(t) };
}

/** Reads a body up to `max` bytes; more throws `too_large` and cancels the stream. */
export async function readCapped(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new FigmaFetchError('too_large');
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new FigmaFetchError('too_large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function retryAfterSec(header: string | null): number {
  return header !== null && /^\d{1,9}$/.test(header.trim())
    ? Number(header.trim())
    : DEFAULT_RETRY_AFTER_SEC;
}

const statusError = (status: number): FigmaFetchError =>
  new FigmaFetchError(
    status === 401 || status === 403
      ? 'unauthorized'
      : status === 404
        ? 'not_found'
        : 'unavailable',
  );

export type FigmaClient = {
  /**
   * GETs `path` and returns the body parsed by `schema`. A status listed in `absentOn` returns null instead of
   * failing. `precheck` sees the parsed JSON before the schema (the node tree size caps).
   */
  get<S extends z.ZodType>(
    endpoint: FigmaEndpoint,
    path: string,
    schema: S,
    opts?: { absentOn?: number[]; precheck?: (json: unknown) => void },
  ): Promise<z.infer<S> | null>;
  /** Requests sent so far, retries included (logged as a count). */
  readonly calls: number;
};

export function createFigmaClient(opts: {
  token: string;
  fetch: typeof fetch;
  sleep: Sleep;
  limits: FigmaLimits;
  log: FigmaLog;
  /** The import's signal: the caller's abort and the import deadline. */
  signal: AbortSignal;
}): FigmaClient {
  const { token, limits, log, signal } = opts;
  let calls = 0;

  async function get<S extends z.ZodType>(
    endpoint: FigmaEndpoint,
    path: string,
    schema: S,
    o: { absentOn?: number[]; precheck?: (json: unknown) => void } = {},
  ): Promise<z.infer<S> | null> {
    if (!path.startsWith('/v1/')) throw new FigmaFetchError('invalid_response');
    for (let retries = 0; ; retries++) {
      if (signal.aborted) throw new FigmaFetchError('timeout');
      const req = timeoutSignal(signal, limits.requestTimeoutMs);
      let res: Response;
      let body: Buffer;
      try {
        calls++;
        res = await opts.fetch(`${FIGMA_API_BASE}${path}`, {
          method: 'GET',
          headers: { 'X-Figma-Token': token, Accept: 'application/json' },
          // A followed redirect would carry the token header to wherever it points.
          redirect: 'manual',
          signal: req.signal,
        });
        if (res.status === 429) {
          await res.body?.cancel().catch(() => undefined);
          const wait = retryAfterSec(res.headers.get('retry-after'));
          log.warn({ endpoint, status: 429, retries, wait }, 'figma rate limited');
          // A long Retry-After is the monthly quota of a View/Collab seat, not a burst limit.
          if (wait > limits.maxRetryAfterSec) throw new FigmaFetchError('quota_exhausted');
          if (retries >= limits.max429Retries) throw new FigmaFetchError('rate_limited');
          req.clear();
          try {
            await opts.sleep(wait * 1000, signal);
          } catch {
            throw new FigmaFetchError('timeout');
          }
          continue;
        }
        log.info({ endpoint, status: res.status }, 'figma request');
        if (res.status < 200 || res.status > 299) {
          await res.body?.cancel().catch(() => undefined);
          if (o.absentOn?.includes(res.status)) return null;
          throw statusError(res.status);
        }
        body = await readCapped(res, limits.maxJsonBytes);
      } catch (err) {
        if (err instanceof FigmaFetchError) throw err;
        throw new FigmaFetchError(req.signal.aborted ? 'timeout' : 'unavailable');
      } finally {
        req.clear();
      }

      let json: unknown;
      try {
        json = JSON.parse(body.toString('utf8'));
      } catch {
        throw new FigmaFetchError('invalid_response');
      }
      o.precheck?.(json);
      const parsed = schema.safeParse(json);
      if (!parsed.success) {
        log.warn(
          { endpoint, issues: parsed.error.issues.length },
          'figma answer failed its schema',
        );
        throw new FigmaFetchError('invalid_response');
      }
      return parsed.data;
    }
  }

  return {
    get,
    get calls() {
      return calls;
    },
  };
}

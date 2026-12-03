import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FIGMA_LIMITS, figmaStylesResponseSchema } from '@page-flow/shared';
import { createFigmaClient, figmaPaths, type FigmaLimits } from './client.js';
import { allowedDownloadUrl, downloadImage } from './download.js';
import { FigmaFetchError, type FigmaFetchErrorCode } from './errors.js';

const TOKEN = 'figd_SECRET-TOKEN-value-1234567890';
const VERSION = { meta: { styles: [] } };

function setup(
  answer: (n: number, init: RequestInit) => Response | Promise<Response>,
  limits: Partial<FigmaLimits> = {},
  signal = new AbortController().signal,
) {
  const log = { info: vi.fn(), warn: vi.fn() };
  const sleep = vi.fn(async (_ms: number, _signal: AbortSignal) => undefined);
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return answer(calls.length, init ?? {});
  });
  const client = createFigmaClient({
    token: TOKEN,
    fetch: fetch as unknown as typeof globalThis.fetch,
    sleep,
    limits: { ...FIGMA_LIMITS, ...limits },
    log,
    signal,
  });
  const get = () =>
    client.get('styles', figmaPaths.styles('AbCdEf012345'), figmaStylesResponseSchema);
  return { client, get, log, sleep, calls };
}

async function code(p: Promise<unknown>): Promise<FigmaFetchErrorCode> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(FigmaFetchError);
  const e = err as FigmaFetchError;
  // Fixed text only: never the token, the URL or a body.
  expect(e.message).not.toContain(TOKEN);
  expect(e.message).not.toContain('api.figma.com');
  expect(e.message).not.toContain('BODY');
  return e.code;
}

const r429 = (retryAfter?: string) =>
  new Response('BODY rate', {
    status: 429,
    headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter },
  });

describe('Figma client', () => {
  it('calls only the fixed base with the token in X-Figma-Token and no redirects', async () => {
    const { get, calls, log } = setup(() => Response.json(VERSION));
    expect(await get()).toEqual(VERSION);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.figma.com/v1/files/AbCdEf012345/styles');
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get('x-figma-token')).toBe(TOKEN);
    expect(headers.get('authorization')).toBeNull();
    expect(calls[0]!.init.redirect).toBe('manual');
    expect(JSON.stringify(log.info.mock.calls)).not.toContain(TOKEN);
    expect(log.info).toHaveBeenCalledWith({ endpoint: 'styles', status: 200 }, 'figma request');
  });

  it('builds paths only from validated keys and ids', () => {
    expect(figmaPaths.nodes('AbCdEf012345', '1:2')).toBe(
      '/v1/files/AbCdEf012345/nodes?ids=1%3A2&geometry=paths',
    );
    expect(figmaPaths.renders('AbCdEf012345', '1:2')).toBe(
      '/v1/images/AbCdEf012345?ids=1%3A2&format=png&scale=1',
    );
    expect(() => figmaPaths.styles('../../evil.com')).toThrow(FigmaFetchError);
    expect(() => figmaPaths.nodes('AbCdEf012345', '1:2&ids=3:4')).toThrow(FigmaFetchError);
  });

  it('waits Retry-After after a 429, then succeeds', async () => {
    const { get, sleep, calls } = setup((n) => (n === 1 ? r429('7') : Response.json(VERSION)));
    expect(await get()).toEqual(VERSION);
    expect(calls).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep.mock.calls[0]![0]).toBe(7000);
  });

  it('waits a default when Retry-After is missing or not a number', async () => {
    const { get, sleep } = setup((n) =>
      n === 1 ? r429() : n === 2 ? r429('Wed, 21 Oct 2026 07:28:00 GMT') : Response.json(VERSION),
    );
    await get();
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([5000, 5000]);
  });

  it('fails rate_limited after three retries (four 429s)', async () => {
    const { get, sleep, calls } = setup(() => r429('1'));
    expect(await code(get())).toBe('rate_limited');
    expect(calls).toHaveLength(4);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it('fails quota_exhausted at once when Retry-After is above the cap', async () => {
    const { get, sleep, calls } = setup(() => r429('259200')); // three days: a seat's monthly quota
    expect(await code(get())).toBe('quota_exhausted');
    expect(calls).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('stops waiting on a 429 when the import aborts', async () => {
    const ctrl = new AbortController();
    const log = { info: vi.fn(), warn: vi.fn() };
    const client = createFigmaClient({
      token: TOKEN,
      fetch: (async () => r429('30')) as unknown as typeof fetch,
      sleep: (await import('./client.js')).abortableSleep,
      limits: { ...FIGMA_LIMITS },
      log,
      signal: ctrl.signal,
    });
    const p = client.get('styles', figmaPaths.styles('AbCdEf012345'), figmaStylesResponseSchema);
    setTimeout(() => ctrl.abort(), 20);
    expect(await code(p)).toBe('timeout');
  });

  it('fails timeout on a hanging request', async () => {
    const { get } = setup(
      (_n, init) =>
        new Promise<Response>((_, reject) =>
          init.signal!.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
      { requestTimeoutMs: 20 },
    );
    expect(await code(get())).toBe('timeout');
  });

  it('fails timeout when the body stalls past the request timeout', async () => {
    const { get } = setup(
      (_n, init) =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('{"name":'));
              init.signal!.addEventListener('abort', () => c.error(new Error('aborted')));
            },
          }),
        ),
      { requestTimeoutMs: 20 },
    );
    expect(await code(get())).toBe('timeout');
  });

  it('fails too_large on a body over the cap, declared or streamed', async () => {
    const big = JSON.stringify({ ...VERSION, pad: 'x'.repeat(200) });
    expect(await code(setup(() => new Response(big), { maxJsonBytes: 100 }).get())).toBe(
      'too_large',
    );
    const streamed = () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(big));
            c.close();
          },
        }),
      );
    const s = streamed();
    expect(s.headers.get('content-length')).toBeNull();
    expect(await code(setup(() => streamed(), { maxJsonBytes: 100 }).get())).toBe('too_large');
  });

  it('fails invalid_response on bad JSON or a schema failure, without the body', async () => {
    expect(await code(setup(() => new Response('BODY not json')).get())).toBe('invalid_response');
    const { get, log } = setup(() => Response.json({ name: 'BODY secret name', version: 7 }));
    expect(await code(get())).toBe('invalid_response');
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('secret name');
  });

  it.each([
    [401, 'unauthorized'],
    [403, 'unauthorized'],
    [404, 'not_found'],
    [500, 'unavailable'],
    [302, 'unavailable'],
  ] as const)('maps status %i to %s', async (status, expected) => {
    expect(
      await code(
        setup(
          () =>
            new Response('BODY error with ' + TOKEN, {
              status,
              headers: status === 302 ? { location: 'https://evil.example/' } : {},
            }),
        ).get(),
      ),
    ).toBe(expected);
  });

  it('maps a network failure to unavailable', async () => {
    expect(
      await code(
        setup(() => {
          throw new TypeError(`fetch failed for https://api.figma.com?token=${TOKEN}`);
        }).get(),
      ),
    ).toBe('unavailable');
  });

  it('returns null for a status the caller expects as absent', async () => {
    const { client } = setup(() => new Response('BODY', { status: 403 }));
    expect(
      await client.get(
        'variables',
        figmaPaths.variables('AbCdEf012345'),
        figmaStylesResponseSchema,
        {
          absentOn: [403, 404],
        },
      ),
    ).toBeNull();
  });
});

describe('allowedDownloadUrl', () => {
  it.each([
    'https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/abc',
    'https://s3-alpha-sig.figma.com/img/ab12/cd34/ref?Expires=1&Signature=x',
    'https://blobs.figma.com/blobs/us/download/figma-alpha/img/0140/371a/ref?sig=x',
  ])('allows %s', (u) => expect(allowedDownloadUrl(u)?.href).toBe(u));

  it.each([
    ['another host', 'https://evil.example/img.png'],
    ['a suffix trick', 'https://s3-alpha-sig.figma.com.evil.example/img'],
    ['http', 'http://s3-alpha-sig.figma.com/img/a'],
    ['userinfo', 'https://user:pw@s3-alpha-sig.figma.com/img/a'],
    ['userinfo to another host', 'https://s3-alpha-sig.figma.com@evil.example/img/a'],
    ['a port', 'https://s3-alpha-sig.figma.com:8443/img/a'],
    ['the default port spelled out', 'https://s3-alpha-sig.figma.com:443/img/a'],
    ['upper case', 'https://S3-ALPHA-SIG.figma.com/img/a'],
    ['a backslash', 'https:\\\\s3-alpha-sig.figma.com/img/a'],
    ['the API host', 'https://api.figma.com/v1/files/x'],
    ['not a string', 42],
    ['garbage', 'not a url'],
  ])('refuses %s', (_, u) => expect(allowedDownloadUrl(u)).toBeNull());
});

describe('downloadImage', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'pf-figma-dl-'));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const url = new URL('https://s3-alpha-sig.figma.com/img/a');
  const run = (res: () => Response, maxBytes = 1024, name = String(Math.random())) => {
    const calls: RequestInit[] = [];
    const fetch = (async (_u: unknown, init: RequestInit) => {
      calls.push(init);
      return res();
    }) as unknown as typeof globalThis.fetch;
    const dest = path.join(dir, name);
    return {
      dest,
      calls,
      result: downloadImage(url, dest, {
        fetch,
        signal: new AbortController().signal,
        timeoutMs: 1000,
        maxBytes,
      }),
    };
  };

  it('streams the bytes to a new file with their sha256, sending no token or header', async () => {
    const { dest, calls, result } = run(() => new Response('PNGBYTES'));
    expect(await result).toEqual({
      ok: true,
      size: 8,
      sha256: createHash('sha256').update('PNGBYTES').digest('hex'),
    });
    expect(await readFile(dest, 'utf8')).toBe('PNGBYTES');
    expect(calls[0]!.redirect).toBe('manual');
    expect(calls[0]!.headers).toBeUndefined();
  });

  it('does not follow a redirect', async () => {
    const { dest, result } = run(
      () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }),
    );
    expect(await result).toEqual({ ok: false, reason: 'redirect', status: 302 });
    await expect(readFile(dest)).rejects.toThrow();
  });

  it('refuses an image over the cap and removes the partial file', async () => {
    const before = await readdir(dir);
    const { result } = run(
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array(600));
              c.enqueue(new Uint8Array(600));
              c.close();
            },
          }),
        ),
    );
    expect(await result).toEqual({ ok: false, reason: 'too_large' });
    expect(await readdir(dir)).toEqual(before);
  });

  it('reports the status of an expired URL', async () => {
    const { result } = run(() => new Response('denied', { status: 403 }));
    expect(await result).toEqual({ ok: false, reason: 'status', status: 403 });
  });
});

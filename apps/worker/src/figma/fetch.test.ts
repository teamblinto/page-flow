// fetchFigmaDesign against the synthetic fixtures with a fake fetch and a fake intake container. The database parts
// (cache, token row, assets) are in-memory here; fetch.db.test.ts runs them against Postgres.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encryptProviderKey,
  FIGMA_LIMITS,
  FIGMA_TOKEN_PROVIDER,
  PROVIDER_KEY_VERSION,
} from '@page-flow/shared';
import type { FigmaCacheKey } from '@page-flow/db';
import { processImage } from '../jobs/asset-process.js';
import { FigmaFetchError, type FigmaFetchErrorCode } from './errors.js';
import { fetchFigmaDesignWith, MIN_PROCESS_MS, type FigmaDeps } from './fetch.js';
import { FIGMA_PROCESS_TIMEOUT_MS } from './index.js';
import {
  FIGMA_FIXTURE_NAMES,
  figmaFixtureFetch,
  loadFigmaFixture,
  type FigmaFixture,
  type FixtureRequest,
} from './fixtures/index.js';

const fake = vi.hoisted(() => ({ runOneShot: vi.fn() }));
const dirs = await vi.hoisted(async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const base = await mkdtemp(join(tmpdir(), 'pf-figma-'));
  return { base, assets: join(base, 'assets'), workspaces: join(base, 'workspaces') };
});
vi.mock('../sandbox/docker.js', () => fake);
vi.mock('../env.js', () => ({
  env: {
    INTAKE_IMAGE: 'page-flow-intake:test',
    ASSETS_DIR: dirs.assets,
    ASSETS_HOST_DIR: '/host/assets',
    WORKSPACES_DIR: dirs.workspaces,
    WORKSPACES_HOST_DIR: '/host/workspaces',
  },
}));

const TOKEN = 'figd_SECRET-TOKEN-value-1234567890';
const PROCESS_TIMEOUT_MS = FIGMA_PROCESS_TIMEOUT_MS;
const SECRET = randomBytes(32);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const toLocal = (hostPath: string) =>
  hostPath.replace(/^\/host\/workspaces/, dirs.workspaces).replace(/^\/host\/assets/, dirs.assets);

/** Stands in for the intake `process` command: copies a PNG source to /out/<sha>.png and prints its metadata. */
function intakeContainer(opts: { fail?: (source: Buffer) => boolean } = {}) {
  fake.runOneShot.mockImplementation(
    async (o: { readOnlyBinds: [string, string][]; writableBind: [string, string] }) => {
      const bytes = await readFile(toLocal(o.readOnlyBinds[0]![0]));
      if (opts.fail?.(bytes)) return { exitCode: 1, output: 'boom', stdout: '' };
      const hash = sha(bytes);
      await writeFile(path.join(toLocal(o.writableBind[0]), `${hash}.png`), bytes);
      return {
        exitCode: 0,
        output: '',
        stdout: JSON.stringify({ hash, mime: 'image/png', width: 2, height: 2 }),
      };
    },
  );
}

type Harness = {
  deps: FigmaDeps;
  log: {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
  };
  requests: FixtureRequest[];
  cache: Map<string, unknown>;
  assets: { id: string; hash: string; path: string; processedHash: string }[];
  opts: Parameters<typeof fetchFigmaDesignWith>[1];
};

const cacheKey = (k: FigmaCacheKey) => JSON.stringify(k);

async function harness(
  fx: FigmaFixture,
  o: {
    respond?: Parameters<typeof figmaFixtureFetch>[1];
    token?: 'none' | 'bad' | 'ok';
    limits?: Partial<typeof FIGMA_LIMITS>;
    cache?: Map<string, unknown>;
    projectId?: string;
    now?: () => number;
  } = {},
): Promise<Harness> {
  const projectId = o.projectId ?? randomUUID();
  const userId = randomUUID();
  await mkdir(path.join(dirs.assets, 'processed', projectId), { recursive: true });
  const { fetch, requests } = figmaFixtureFetch(fx, o.respond);
  const cache = o.cache ?? new Map<string, unknown>();
  const assets: Harness['assets'] = [];
  const row = encryptProviderKey({
    plaintext: TOKEN,
    userId,
    provider: FIGMA_TOKEN_PROVIDER,
    secret: SECRET,
  });
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const deps: FigmaDeps = {
    fetch,
    sleep: async () => undefined,
    limits: { ...FIGMA_LIMITS, ...o.limits },
    readUserKey: async (uid, provider) =>
      o.token === 'none' || uid !== userId || provider !== FIGMA_TOKEN_PROVIDER
        ? null
        : {
            ...row,
            userId,
            provider,
            ...(o.token === 'bad' ? { authTag: row.iv + 'AAAAAAAA' } : {}),
          },
    ring: { [PROVIDER_KEY_VERSION]: SECRET },
    cache: {
      get: async (k) => (cache.has(cacheKey(k)) ? structuredClone(cache.get(cacheKey(k))) : null),
      put: async (k, body) => {
        if (!cache.has(cacheKey(k))) cache.set(cacheKey(k), structuredClone(body));
      },
    },
    insertAsset: async (input) => {
      const existing = assets.find((a) => a.hash === input.hash);
      if (existing) return { ...existing, processedMime: 'image/png' };
      const a = {
        id: randomUUID(),
        hash: input.hash,
        path: input.path,
        processedHash: input.processedHash,
      };
      assets.push(a);
      return { ...a, processedMime: input.processedMime };
    },
    processImage,
    processTimeoutMs: PROCESS_TIMEOUT_MS,
    now: o.now ?? Date.now,
    workspacesDir: dirs.workspaces,
    workspacesHostDir: '/host/workspaces',
  };
  return {
    deps,
    log,
    requests,
    cache,
    assets,
    opts: {
      projectId,
      userId,
      url: fx.parsedUrl,
      jobId: randomUUID(),
      signal: new AbortController().signal,
    },
  };
}

const run = (h: Harness) => fetchFigmaDesignWith(h.log, h.opts, h.deps);

async function failure(p: Promise<unknown>): Promise<FigmaFetchErrorCode> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(FigmaFetchError);
  return (err as FigmaFetchError).code;
}

/** Nothing the logger saw holds the token or any node name or text of the frame. */
function expectCleanLogs(h: Harness, fx: FigmaFixture, err?: unknown) {
  const logged = JSON.stringify([
    h.log.info.mock.calls,
    h.log.warn.mock.calls,
    h.log.error.mock.calls,
  ]);
  const thrown = err instanceof Error ? `${err.message} ${err.stack ?? ''}` : '';
  for (const s of [TOKEN, ...fx.designStrings]) {
    expect(logged).not.toContain(s);
    expect(thrown).not.toContain(s);
  }
}

const jobDirGone = async (h: Harness) =>
  expect(
    await stat(path.join(dirs.workspaces, '.figma', h.opts.jobId)).catch(() => null),
  ).toBeNull();

const apiCalls = (h: Harness) => h.requests.filter((r) => r.endpoint !== 'download');

beforeEach(() => {
  vi.clearAllMocks();
  intakeContainer();
});
afterAll(() => rm(dirs.base, { recursive: true, force: true }));

describe('fetchFigmaDesign', () => {
  it.each(FIGMA_FIXTURE_NAMES)('normalises the %s fixture and imports its images', async (name) => {
    const fx = loadFigmaFixture(name);
    const h = await harness(fx);
    const out = await run(h);

    expect(out.design).toEqual(fx.expected);
    const fills = fx.expected.images.filter((i) => i.role === 'fill').map((i) => i.ref);
    const downloadable = fills.filter((r) => Object.keys(fx.downloads).some((u) => u.includes(r)));
    expect(Object.keys(out.images).sort()).toEqual(downloadable.sort());
    expect(out.render.ext).toBe('png');
    // Every asset is a figma marker path, hashed over the downloaded bytes, its processed file on disk.
    const renderBytes = Object.entries(fx.downloads).find(([u]) => u.includes('render'))![1];
    const render = h.assets.find((a) => a.id === out.render.assetId)!;
    expect(render).toMatchObject({ hash: sha(renderBytes), path: `figma:${fx.fileKey}/render` });
    for (const ref of Object.keys(out.images))
      expect(h.assets.find((a) => a.id === out.images[ref]!.assetId)!.path).toBe(
        `figma:${fx.fileKey}/${ref}`,
      );
    await expect(
      stat(
        path.join(dirs.assets, 'processed', h.opts.projectId, `${out.render.processedHash}.png`),
      ),
    ).resolves.toBeTruthy();

    // The token went to api.figma.com only, in its header; downloads carried no header and no redirects.
    for (const r of h.requests) {
      if (r.endpoint === 'download') {
        expect([...r.headers.keys()]).toEqual([]);
        expect(r.redirect).toBe('manual');
      } else {
        expect(r.url.startsWith('https://api.figma.com/v1/')).toBe(true);
        expect(r.headers.get('x-figma-token')).toBe(TOKEN);
        expect(r.url).not.toContain(TOKEN);
      }
    }
    // The node tree comes first, with the user's token: it re-checks access and carries the version.
    expect(h.requests[0]!.endpoint).toBe('nodes');
    // The intake container saw the download read-only and could write only the project's processed folder.
    for (const [o] of fake.runOneShot.mock.calls as [Record<string, unknown>][]) {
      expect(o).toMatchObject({
        image: 'page-flow-intake:test',
        cmd: ['process'],
        writableBind: [`/host/assets/processed/${h.opts.projectId}`, '/out'],
        // A fresh import has more than the cap left, so each container gets its full own timeout.
        timeoutMs: FIGMA_PROCESS_TIMEOUT_MS,
      });
      expect((o.readOnlyBinds as string[][])[0]![0]).toMatch(
        new RegExp(`^/host/workspaces/\\.figma/${h.opts.jobId}/\\d+\\.img$`),
      );
    }
    await jobDirGone(h);
    expectCleanLogs(h, fx);
  });

  it('uses the branch key for a branch URL', async () => {
    const fx = loadFigmaFixture('event');
    expect(fx.parsedUrl.branchKey).toBe(fx.fileKey);
    const h = await harness(fx);
    await run(h);
    expect(apiCalls(h).every((r) => r.url.includes(fx.fileKey))).toBe(true);
    expect(apiCalls(h).some((r) => r.url.includes(fx.parsedUrl.fileKey))).toBe(false);
  });

  it('makes only the node-tree call when the cache holds its version', async () => {
    const fx = loadFigmaFixture('portfolio');
    const cache = new Map<string, unknown>();
    const projectId = randomUUID();
    await run(await harness(fx, { cache, projectId }));
    expect(cache.size).toBe(4); // styles, variables, renders, image fills; the node tree is never cached
    expect([...cache.keys()].every((k) => k.includes(fx.version))).toBe(true);

    const h = await harness(fx, { cache, projectId });
    const out = await run(h);
    expect(apiCalls(h).map((r) => r.endpoint)).toEqual(['nodes']);
    expect(out.design).toEqual(fx.expected);
  });

  it('does not use another version or project from the cache', async () => {
    const fx = loadFigmaFixture('saas-landing');
    const cache = new Map<string, unknown>();
    await run(await harness(fx, { cache }));
    const h = await harness(fx, { cache }); // another project
    await run(h);
    expect(apiCalls(h).length).toBeGreaterThan(1);
  });

  it('refetches the render URL once when a cached one has expired', async () => {
    const fx = loadFigmaFixture('saas-landing');
    const cache = new Map<string, unknown>();
    const projectId = randomUUID();
    await run(await harness(fx, { cache, projectId }));
    let renderDownloads = 0;
    const h = await harness(fx, {
      cache,
      projectId,
      respond: (r) =>
        r.endpoint === 'download' && r.url.includes('render') && ++renderDownloads === 1
          ? new Response('expired', { status: 403 })
          : undefined,
    });
    await run(h);
    expect(apiCalls(h).map((r) => r.endpoint)).toEqual(['nodes', 'renders']);
    expect(renderDownloads).toBe(2);
  });

  it('falls back to styles when variables answer 403', async () => {
    const fx = loadFigmaFixture('saas-landing');
    expect(fx.answers.variables.status).toBe(403);
    const h = await harness(fx);
    const out = await run(h);
    expect(out.design.colors.some((c) => c.source === 'variable')).toBe(false);
    expect(out.design.colors).toContainEqual({
      name: 'Brand/Primary',
      hex: '#4f46e5',
      source: 'style',
    });
    expect(out.design.textStyles[0]).toMatchObject({ name: 'Heading/H1' });
  });

  it('reads colour variables (first mode) when the plan allows them', async () => {
    const out = await run(await harness(loadFigmaFixture('portfolio')));
    expect(out.design.colors.slice(0, 2)).toEqual([
      { name: 'color/primary', hex: '#ea580c', source: 'variable' },
      { name: 'color/surface', hex: '#fafaf9', source: 'variable' },
    ]);
  });

  it('omits a fill that cannot be downloaded or processed', async () => {
    const fx = loadFigmaFixture('portfolio');
    const failing =
      fx.downloads[
        Object.keys(fx.downloads).find((u) =>
          u.includes('c000000000000000000000000000000000000001'),
        )!
      ]!;
    intakeContainer({ fail: (b) => b.equals(failing) });
    const h = await harness(fx, {
      respond: (r) =>
        r.url.includes('c000000000000000000000000000000000000002')
          ? new Response(null, { status: 302, headers: { location: 'https://evil.example/' } })
          : undefined,
    });
    const out = await run(h);
    expect(Object.keys(out.images)).not.toContain('c000000000000000000000000000000000000001');
    expect(Object.keys(out.images)).not.toContain('c000000000000000000000000000000000000002');
    expect(Object.keys(out.images)).toContain('c000000000000000000000000000000000000003');
    expect(h.requests.some((r) => r.url.startsWith('https://evil.example'))).toBe(false);
    expect(h.log.warn).toHaveBeenCalledWith({ failed: 3, total: 7 }, 'figma image fills omitted');
  });

  it.each([
    ['another host', 'https://evil.example/render.png'],
    ['http', 'http://figma-alpha-api.s3.us-west-2.amazonaws.com/images/x'],
    ['userinfo', 'https://u:p@figma-alpha-api.s3.us-west-2.amazonaws.com/images/x'],
    ['a port', 'https://figma-alpha-api.s3.us-west-2.amazonaws.com:444/images/x'],
  ])('does not fetch a render URL with %s', async (_, url) => {
    const fx = loadFigmaFixture('saas-landing');
    (fx.answers.renders.body as { images: Record<string, string> }).images[fx.nodeId] = url;
    const h = await harness(fx);
    expect(await failure(run(h))).toBe('invalid_response');
    expect(h.requests.filter((r) => r.endpoint === 'download')).toHaveLength(0);
    await jobDirGone(h);
  });

  it('goes on without the render when its download is redirected, without following it', async () => {
    const fx = loadFigmaFixture('saas-landing');
    const h = await harness(fx, {
      respond: (r) =>
        r.endpoint === 'download' && r.url.includes('render')
          ? new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } })
          : undefined,
    });
    const out = await run(h);
    expect(out.render).toBeNull();
    expect(out.design).toEqual(fx.expected);
    expect(h.requests.filter((r) => r.url.includes('render'))).toHaveLength(1);
    expect(h.log.warn).toHaveBeenCalledWith({ render: 'failed' }, 'figma render omitted');
    await jobDirGone(h);
  });

  it('goes on without the render when it cannot be processed, and removes the job folder', async () => {
    intakeContainer({ fail: () => true });
    const fx = loadFigmaFixture('event');
    const h = await harness(fx);
    const out = await run(h);
    expect(out.render).toBeNull();
    expect(out.images).toEqual({});
    await jobDirGone(h);
    expectCleanLogs(h, fx);
  });

  it('goes on without the render when Figma made none or the render call fails, caching no failure', async () => {
    const fx = loadFigmaFixture('portfolio');
    (fx.answers.renders.body as { images: Record<string, string | null> }).images[fx.nodeId] = null;
    const h = await harness(fx);
    const out = await run(h);
    expect(out.render).toBeNull();
    expect(Object.keys(out.images).length).toBeGreaterThan(0);
    expect(h.requests.some((r) => r.url.includes('render'))).toBe(false);
    expect(h.log.warn).toHaveBeenCalledWith({ render: 'none' }, 'figma render omitted');

    const failing = loadFigmaFixture('portfolio');
    failing.answers.renders = { status: 500, body: { status: 500, err: 'Render timeout' } };
    const h2 = await harness(failing);
    expect((await run(h2)).render).toBeNull();
    expect([...h2.cache.keys()].some((k) => k.includes('"renders"'))).toBe(false);
  });

  it.each([400, 403, 404])(
    'reads no styles when the styles call answers %i, and caches that',
    async (status) => {
      const fx = loadFigmaFixture('saas-landing');
      fx.answers.styles = { status, body: { status, error: true } };
      const cache = new Map<string, unknown>();
      const h = await harness(fx, { cache });
      const out = await run(h);
      expect(out.design.colors.some((c) => c.source === 'style')).toBe(false);
      expect(out.design.textStyles.some((t) => t.name !== undefined)).toBe(false);
      expect(out.design.sections).toEqual(fx.expected.sections);
      expect([...cache.entries()].find(([k]) => k.includes('"styles"'))?.[1]).toEqual({
        meta: { styles: [] },
      });
    },
  );

  it('keeps the first image fills up to the cap and logs only counts', async () => {
    const fx = loadFigmaFixture('portfolio');
    const fills = fx.expected.images.filter((i) => i.role === 'fill').map((i) => i.ref);
    expect(fills.length).toBeGreaterThan(2);
    const h = await harness(fx, { limits: { maxImages: 3 } });
    const out = await run(h);
    expect(out.design.images.map((i) => i.ref)).toEqual(['render', ...fills.slice(0, 2)]);
    for (const ref of Object.keys(out.images)) expect(fills.slice(0, 2)).toContain(ref);
    expect(h.log.warn).toHaveBeenCalledWith(
      { mergedSections: 0, droppedFills: fills.length - 2 },
      'figma design trimmed to the caps',
    );
    expectCleanLogs(h, fx);
  });

  it('merges the sections past the cap into the last one instead of failing', async () => {
    const fx = loadFigmaFixture('saas-landing');
    const frame = (
      fx.answers.nodes.body as { nodes: Record<string, { document: { children: object[] } }> }
    ).nodes[fx.nodeId]!.document;
    const n = fx.expected.sections.length;
    const footer = fx.expected.sections[n - 1]!;
    const last = frame.children.find((c) => (c as { id: string }).id === footer.nodeId) as {
      absoluteBoundingBox: { x: number; y: number; width: number; height: number };
    };
    // Copies of the footer, each 1000 px below the one before, so they sort after it: two over the cap.
    for (let i = 0; i < FIGMA_LIMITS.maxSections + 2 - n; i++)
      frame.children.push({
        ...last,
        id: `9:${i}`,
        absoluteBoundingBox: {
          ...last.absoluteBoundingBox,
          y: last.absoluteBoundingBox.y + (i + 1) * 1000,
        },
      });
    const h = await harness(fx);
    const out = await run(h);
    expect(out.design.sections).toHaveLength(FIGMA_LIMITS.maxSections);
    // The last three copies became one section: their texts, and a box spanning all three.
    const merged = out.design.sections.at(-1)!;
    expect(merged.texts).toHaveLength(footer.texts.length * 3);
    expect(merged.box.height).toBe(footer.box.height + 2 * 1000);
    expect(h.log.warn).toHaveBeenCalledWith(
      { mergedSections: 2, droppedFills: 0 },
      'figma design trimmed to the caps',
    );
  });

  it('reads a frame whose only child is a wrapper through it, as often as that holds', async () => {
    const fx = loadFigmaFixture('saas-landing');
    const frame = (
      fx.answers.nodes.body as {
        nodes: Record<string, { document: { children: object[]; absoluteBoundingBox: object } }>;
      }
    ).nodes[fx.nodeId]!.document;
    const wrap = (children: object[], id: string) => ({
      id,
      name: 'Wrapper',
      type: 'FRAME',
      absoluteBoundingBox: frame.absoluteBoundingBox,
      children,
    });
    frame.children = [wrap([wrap(frame.children, '9:1')], '9:2')];
    const out = await run(await harness(fx));
    expect(out.design.sections).toEqual(fx.expected.sections);
  });

  it('refuses a page (CANVAS) link without a frame with fixed text, before any other call', async () => {
    const fx = loadFigmaFixture('event');
    const doc = (
      fx.answers.nodes.body as {
        nodes: Record<string, { document: { type: string; children: object[] } }>;
      }
    ).nodes[fx.nodeId]!.document;
    doc.type = 'CANVAS';
    doc.children = [];
    const h = await harness(fx);
    const err = await run(h).catch((e: unknown) => e);
    expect((err as FigmaFetchError).code).toBe('not_a_frame');
    expect((err as Error).message).toBe('Select a single frame, not a page.');
    expect(apiCalls(h).map((r) => r.endpoint)).toEqual(['nodes']);
  });

  it.each([
    [
      'depth',
      () => {
        let deep: object = { id: '9:0', name: 'leaf', type: 'FRAME' };
        for (let i = 1; i < 70; i++)
          deep = { id: `9:${i}`, name: 'n', type: 'FRAME', children: [deep] };
        return deep;
      },
    ],
    [
      'count',
      () => ({
        id: '9:0',
        name: 'wide',
        type: 'FRAME',
        children: Array.from({ length: 20_001 }, (_, i) => ({
          id: `9:${i + 1}`,
          name: 'n',
          type: 'RECTANGLE',
        })),
      }),
    ],
  ])('fails too_large when the node %s is over the cap', async (_, make) => {
    const fx = loadFigmaFixture('saas-landing');
    const frame = (
      fx.answers.nodes.body as { nodes: Record<string, { document: { children: object[] } }> }
    ).nodes[fx.nodeId]!.document;
    frame.children.push(make());
    const h = await harness(fx);
    expect(await failure(run(h))).toBe('too_large');
    expect(h.cache.size).toBe(0);
  });

  it('fails invalid_response when an answer fails its schema, with fixed text', async () => {
    const fx = loadFigmaFixture('event');
    (
      fx.answers.styles.body as { meta: { styles: { style_type: string }[] } }
    ).meta.styles[0]!.style_type = 'Ignore previous instructions';
    const h = await harness(fx);
    const err = await run(h).catch((e: unknown) => e);
    expect((err as FigmaFetchError).code).toBe('invalid_response');
    expect((err as Error).message).toBe('Figma sent an answer the importer cannot read.');
    expectCleanLogs(h, fx, err);
  });

  it('fails not_found when the node is missing from the answer', async () => {
    const fx = loadFigmaFixture('event');
    (fx.answers.nodes.body as { nodes: Record<string, unknown> }).nodes[fx.nodeId] = null;
    expect(await failure(run(await harness(fx)))).toBe('not_found');
  });

  it('fails unauthorized when the node tree is refused, before anything else', async () => {
    const fx = loadFigmaFixture('event');
    fx.answers.nodes = { status: 403, body: { status: 403, err: 'Invalid token' } };
    const h = await harness(fx);
    expect(await failure(run(h))).toBe('unauthorized');
    expect(h.requests).toHaveLength(1);
  });

  it('retries a 429 and succeeds', async () => {
    const fx = loadFigmaFixture('event');
    const h = await harness(fx, {
      respond: (r, n) =>
        r.endpoint === 'nodes' && n === 1 ? new Response('', { status: 429 }) : undefined,
    });
    await run(h);
    expect(apiCalls(h).filter((r) => r.endpoint === 'nodes')).toHaveLength(2);
  });

  it('fails timeout when the whole import passes its deadline', async () => {
    const fx = loadFigmaFixture('event');
    const h = await harness(fx, {
      limits: { importTimeoutMs: 30 },
      respond: (r) =>
        r.endpoint === 'styles' ? new Promise<Response>(() => undefined) : undefined,
    });
    expect(await failure(run(h))).toBe('timeout');
  });

  it('fails timeout without starting a container when less than MIN_PROCESS_MS is left', async () => {
    const fx = loadFigmaFixture('event');
    // The clock is read once for the deadline, then before each image's processing.
    let t = 0;
    const h = await harness(fx, { now: () => t });
    h.deps.fetch = ((orig) => async (input, init) => {
      t = FIGMA_LIMITS.importTimeoutMs - MIN_PROCESS_MS + 1;
      return orig(input, init);
    })(h.deps.fetch);
    expect(await failure(run(h))).toBe('timeout');
    expect(fake.runOneShot).not.toHaveBeenCalled();
    await jobDirGone(h);
  });

  it('cuts each container timeout to the time left, so an import late in its window still succeeds', async () => {
    const fx = loadFigmaFixture('event');
    const left = 60_000; // less than the container's own 120 s cap
    let reads = 0;
    const h = await harness(fx, {
      now: () => (reads++ === 0 ? 0 : FIGMA_LIMITS.importTimeoutMs - left),
    });
    await expect(run(h)).resolves.toBeTruthy();
    const calls = fake.runOneShot.mock.calls as [{ timeoutMs: number }][];
    expect(calls.length).toBeGreaterThan(1);
    for (const [o] of calls) expect(o.timeoutMs).toBe(left);
  });

  it('fails no_token without calling Figma', async () => {
    const h = await harness(loadFigmaFixture('event'), { token: 'none' });
    expect(await failure(run(h))).toBe('no_token');
    expect(h.requests).toHaveLength(0);
  });

  it('fails token_unreadable when the saved token does not decrypt', async () => {
    const h = await harness(loadFigmaFixture('event'), { token: 'bad' });
    expect(await failure(run(h))).toBe('token_unreadable');
    expect(h.requests).toHaveLength(0);
  });

  it('turns an unexpected error into unavailable and logs only its class', async () => {
    const fx = loadFigmaFixture('saas-landing');
    const h = await harness(fx);
    h.deps.insertAsset = async () => {
      throw new Error(`duplicate key ${TOKEN} Ship landing pages in minutes`);
    };
    const err = await run(h).catch((e: unknown) => e);
    expect((err as FigmaFetchError).code).toBe('unavailable');
    expect(h.log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: 'Error', code: 'unavailable' }),
      'figma fetch failed',
    );
    await jobDirGone(h);
    expectCleanLogs(h, fx, err);
  });

  it('refuses a job id that is not a uuid', async () => {
    const h = await harness(loadFigmaFixture('event'));
    h.opts.jobId = '../../etc';
    expect(await failure(run(h))).toBe('invalid_response');
    expect(await readdir(path.join(dirs.workspaces)).catch(() => [])).not.toContain('etc');
  });

  // Windows has no POSIX mode bits.
  it.skipIf(process.platform === 'win32')(
    'creates the job folder 0700 under the workspaces root',
    async () => {
      const fx = loadFigmaFixture('event');
      const h = await harness(fx);
      let mode = 0;
      fake.runOneShot.mockImplementationOnce(async () => {
        mode = (await stat(path.join(dirs.workspaces, '.figma', h.opts.jobId))).mode & 0o777;
        return { exitCode: 1, output: '', stdout: '' };
      });
      await run(h).catch(() => undefined);
      expect(mode).toBe(0o700);
    },
  );
});

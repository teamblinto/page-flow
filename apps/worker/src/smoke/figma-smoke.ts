// Live Figma smoke test (P14.5, D29h): one real import fetch, no model, no database, no Docker.
// Run: FIGMA_SMOKE_TOKEN=figd_… FIGMA_SMOKE_URL='https://www.figma.com/design/…?node-id=1-2' \
//        node apps/worker/dist/smoke/figma-smoke.js
// It calls every endpoint the worker reads, validates and normalises the answers, checks every render and fill URL
// against FIGMA_DOWNLOAD_HOSTS (the live confirmation of that list) and downloads the render into a temp folder.
// Output is counts and statuses only: never the token, the file key, node names or text.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  countFigmaNodes,
  FIGMA_LIMITS,
  FIGMA_NODE_LIMITS,
  figmaApiFileKey,
  figmaImageFillsResponseSchema,
  figmaLocalVariablesResponseSchema,
  figmaNodesResponseSchema,
  figmaRendersResponseSchema,
  figmaStylesResponseSchema,
  parseFigmaUrl,
} from '@page-flow/shared';
import { abortableSleep, createFigmaClient, figmaPaths, type FigmaLog } from '../figma/client.js';
import { allowedDownloadUrl, downloadImage } from '../figma/download.js';
import { FigmaFetchError } from '../figma/errors.js';
import { mainFrame, normalizeFigmaDesign } from '../figma/normalize.js';

/** A URL Figma returned that the importer would refuse; carries only its hostname. */
class RefusedHostError extends Error {
  constructor(readonly host: string) {
    super('download host not allowed');
  }
}

const silent: FigmaLog = { info: () => {}, warn: () => {} };

/** The hostname of a refused download URL, or a placeholder when it is not a URL. */
function hostOf(raw: unknown): string {
  try {
    return typeof raw === 'string' ? new URL(raw).hostname || '(no host)' : '(not a URL)';
  } catch {
    return '(not a URL)';
  }
}

/** The node tree caps on the raw JSON, as fetch.ts checks them before the recursive schema walks it. */
function precheckNodes(json: unknown): void {
  const nodes = json && typeof json === 'object' ? (json as { nodes?: unknown }).nodes : undefined;
  if (!nodes || typeof nodes !== 'object') return;
  let total = 0;
  for (const entry of Object.values(nodes as Record<string, unknown>)) {
    const doc =
      entry && typeof entry === 'object' ? (entry as { document?: unknown }).document : undefined;
    const { count, depth } = countFigmaNodes(doc, {
      maxDepth: FIGMA_NODE_LIMITS.maxDepth,
      maxNodes: FIGMA_NODE_LIMITS.maxNodes - total,
    });
    total += count;
    if (depth > FIGMA_NODE_LIMITS.maxDepth || total > FIGMA_NODE_LIMITS.maxNodes)
      throw new FigmaFetchError('too_large');
  }
}

export type SmokeReport = {
  sections: number;
  texts: number;
  images: number;
  colors: number;
  textStyles: number;
  styles: 'available' | 'unavailable';
  variables: 'available' | 'unavailable';
  fillUrls: number;
  renderBytes: number;
  requests: number;
};

/** One import fetch against the real API (or a fake `fetch` in tests). Throws FigmaFetchError or RefusedHostError. */
export async function smoke(opts: {
  token: string;
  url: string;
  fetch: typeof fetch;
  signal: AbortSignal;
}): Promise<SmokeReport> {
  const parsed = parseFigmaUrl(opts.url);
  if (!parsed) throw new FigmaFetchError('invalid_response');
  const fileKey = figmaApiFileKey(parsed);
  const limits = { ...FIGMA_LIMITS };
  const client = createFigmaClient({
    token: opts.token,
    fetch: opts.fetch,
    sleep: abortableSleep,
    limits,
    log: silent,
    signal: opts.signal,
  });
  const required = <T>(v: T | null): T => {
    if (v === null) throw new FigmaFetchError('unavailable');
    return v;
  };

  const nodes = required(
    await client.get('nodes', figmaPaths.nodes(fileKey, parsed.nodeId), figmaNodesResponseSchema, {
      precheck: precheckNodes,
    }),
  );
  const selected = nodes.nodes[parsed.nodeId]?.document;
  if (!selected) throw new FigmaFetchError('not_found');
  const frame = selected.type === 'CANVAS' ? mainFrame(selected) : selected;
  if (!frame) throw new FigmaFetchError('not_a_frame');
  const nodeId = frame.id;
  const styles = await client.get('styles', figmaPaths.styles(fileKey), figmaStylesResponseSchema, {
    absentOn: [400, 403, 404],
  });
  const variables = await client.get(
    'variables',
    figmaPaths.variables(fileKey),
    figmaLocalVariablesResponseSchema,
    { absentOn: [403, 404] },
  );
  const design = normalizeFigmaDesign({
    fileKey,
    nodeId,
    version: nodes.version,
    frame,
    styles,
    variables,
    limits,
  });
  const renders = required(
    await client.get('renders', figmaPaths.renders(fileKey, nodeId), figmaRendersResponseSchema),
  );
  const fills = required(
    await client.get('image_fills', figmaPaths.imageFills(fileKey), figmaImageFillsResponseSchema),
  );

  // Every URL the API handed back, not only the ones this frame uses: the point is to confirm the host list.
  const renderRaw = renders.images[nodeId];
  if (renderRaw === null || renderRaw === undefined) throw new FigmaFetchError('image_failed');
  const render = allowedDownloadUrl(renderRaw);
  if (!render) throw new RefusedHostError(hostOf(renderRaw));
  const fillUrls = Object.values(fills.meta.images);
  for (const raw of fillUrls) if (!allowedDownloadUrl(raw)) throw new RefusedHostError(hostOf(raw));

  const dir = await mkdtemp(path.join(tmpdir(), 'pf-figma-smoke-'));
  try {
    const dl = await downloadImage(render, path.join(dir, 'render.img'), {
      fetch: opts.fetch,
      signal: opts.signal,
      timeoutMs: limits.requestTimeoutMs,
      maxBytes: limits.maxImageBytes,
    });
    if (!dl.ok) throw new FigmaFetchError('image_failed');
    return {
      sections: design.sections.length,
      texts: design.sections.reduce((n, s) => n + s.texts.length, 0),
      images: design.images.length,
      colors: design.colors.length,
      textStyles: design.textStyles.length,
      styles: styles ? 'available' : 'unavailable',
      variables: variables ? 'available' : 'unavailable',
      fillUrls: fillUrls.length,
      renderBytes: dl.size,
      requests: client.calls,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Exit code. Skips (0) when the token or the URL is missing, e.g. on fork PRs. */
export async function main(
  e: NodeJS.ProcessEnv = process.env,
  deps: { fetch: typeof fetch } = { fetch: (input, init) => fetch(input, init) },
): Promise<number> {
  const token = e.FIGMA_SMOKE_TOKEN;
  const url = e.FIGMA_SMOKE_URL;
  if (!token || !url) {
    console.log('figma smoke skipped');
    return 0;
  }
  if (!parseFigmaUrl(url)) {
    console.error('figma smoke failed: FIGMA_SMOKE_URL is not a Figma design frame URL');
    return 1;
  }
  try {
    const r = await smoke({
      token,
      url,
      fetch: deps.fetch,
      signal: AbortSignal.timeout(FIGMA_LIMITS.importTimeoutMs),
    });
    console.log(
      `figma smoke passed: sections=${r.sections} texts=${r.texts} images=${r.images} colors=${r.colors} ` +
        `textStyles=${r.textStyles} styles=${r.styles} variables=${r.variables} fillUrls=${r.fillUrls} ` +
        `renderBytes=${r.renderBytes} requests=${r.requests}`,
    );
    return 0;
  } catch (err) {
    // Only fixed codes and a hostname: the client's errors never hold the token or a response body.
    if (err instanceof RefusedHostError)
      console.error(`figma smoke failed: download host not allowed: ${err.host}`);
    else if (err instanceof FigmaFetchError) console.error(`figma smoke failed: ${err.code}`);
    else console.error(`figma smoke failed: ${err instanceof Error ? err.name : typeof err}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}

// fetchFigmaDesign's body (D29c-e): node tree (with the version), project-scoped cache, Figma calls, normalisation, images.
// Dependencies are injected so tests run it against fixtures without network, database or Docker.
import { lstat, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  figmaApiFileKey,
  figmaAssetPath,
  figmaImageFillsResponseSchema,
  figmaLocalVariablesResponseSchema,
  figmaNodesResponseSchema,
  figmaRendersResponseSchema,
  figmaStylesResponseSchema,
  FIGMA_NODE_LIMITS,
  countFigmaNodes,
  PROCESSED_IMAGE_EXT,
  type FigmaCacheKind,
  type FigmaUrl,
} from '@page-flow/shared';
import type { z } from 'zod';
import type { FigmaCacheKey } from '@page-flow/db';
import type { ProcessImageResult } from '../jobs/asset-process.js';
import {
  createFigmaClient,
  figmaPaths,
  timeoutSignal,
  type FigmaClient,
  type FigmaEndpoint,
  type FigmaLimits,
  type FigmaLog,
  type Sleep,
} from './client.js';
import { allowedDownloadUrl, downloadImage } from './download.js';
import { FigmaFetchError } from './errors.js';
import { sectionCode } from './codegen.js';
import { mainFrame, normalizeFigmaDesign, selectSections } from './normalize.js';
import { resolveFigmaToken, type TokenDeps } from './token.js';
import type { FetchFigmaDesignResult, FigmaImageAsset } from './index.js';

export type FigmaAssetInput = {
  projectId: string;
  hash: string;
  processedHash: string;
  processedMime: string;
  size: number;
  filename: string;
  path: string;
  createdBy?: string | null;
};

export type FigmaDeps = TokenDeps & {
  fetch: typeof fetch;
  sleep: Sleep;
  limits: FigmaLimits;
  cache: {
    get: (key: FigmaCacheKey) => Promise<unknown>;
    put: (key: FigmaCacheKey, body: unknown) => Promise<void>;
  };
  /** `insertFigmaAsset`. */
  insertAsset: (
    input: FigmaAssetInput,
  ) => Promise<{ id: string; processedHash: string | null; processedMime: string | null }>;
  /** `processImage` (jobs/asset-process.ts): the intake `process` container for one downloaded image. */
  processImage: (
    projectId: string,
    hostSource: string,
    timeoutMs: number,
  ) => Promise<ProcessImageResult>;
  /** The `process` container's own timeout cap; a container gets the smaller of this and the time left. */
  processTimeoutMs: number;
  /** The clock the import deadline is measured on (`Date.now`). */
  now: () => number;
  /** `env.WORKSPACES_DIR` / `env.WORKSPACES_HOST_DIR`: the per-job folder, as the worker and Docker see it. */
  workspacesDir: string;
  workspacesHostDir: string;
};

export type FetchOpts = {
  projectId: string;
  userId: string;
  url: FigmaUrl;
  jobId: string;
  signal: AbortSignal;
};

const JOB_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NODE_ID_RE = /^\d{1,12}:\d{1,12}$/;
const FILE_KEY_RE = /^[A-Za-z0-9]{10,128}$/;

/** Folder of a job's downloads under the workspaces root; the leading `.` keeps it clear of project slugs. */
/** Below this much time left before the import deadline, no `process` container is started. */
export const MIN_PROCESS_MS = 5_000;

export const figmaJobDir = (root: string, jobId: string) => path.join(root, '.figma', jobId);

/** The node tree caps, checked on the raw JSON before the recursive schema walks it. */
function precheckNodes(json: unknown): void {
  const nodes = json && typeof json === 'object' ? (json as { nodes?: unknown }).nodes : undefined;
  if (!nodes || typeof nodes !== 'object') return; // the schema reports the shape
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

const errName = (err: unknown) =>
  err instanceof Error ? err.constructor.name : typeof err === 'object' ? 'object' : typeof err;

export async function fetchFigmaDesignWith(
  log: FigmaLog & { error: (obj: object, msg: string) => void },
  opts: FetchOpts,
  deps: FigmaDeps,
): Promise<FetchFigmaDesignResult> {
  const deadline = timeoutSignal(opts.signal, deps.limits.importTimeoutMs);
  const deadlineAt = deps.now() + deps.limits.importTimeoutMs;
  try {
    return await run(log, opts, deps, { signal: deadline.signal, deadlineAt });
  } catch (err) {
    if (err instanceof FigmaFetchError) {
      log.warn({ projectId: opts.projectId, code: err.code }, 'figma fetch failed');
      throw err;
    }
    // Anything else (database, filesystem) may carry text; only its class name is logged.
    const code = deadline.signal.aborted ? 'timeout' : 'unavailable';
    log.error({ projectId: opts.projectId, code, err: errName(err) }, 'figma fetch failed');
    throw new FigmaFetchError(code);
  } finally {
    deadline.clear();
  }
}

async function run(
  log: FigmaLog,
  opts: FetchOpts,
  deps: FigmaDeps,
  { signal, deadlineAt }: { signal: AbortSignal; deadlineAt: number },
): Promise<FetchFigmaDesignResult> {
  const { projectId, userId, jobId } = opts;
  const fileKey = figmaApiFileKey(opts.url);
  if (!JOB_ID_RE.test(jobId) || !FILE_KEY_RE.test(fileKey) || !NODE_ID_RE.test(opts.url.nodeId))
    throw new FigmaFetchError('invalid_response');

  const token = await resolveFigmaToken(userId, deps);
  const client = createFigmaClient({
    token,
    fetch: deps.fetch,
    sleep: deps.sleep,
    limits: deps.limits,
    log,
    signal,
  });

  // D29d: the node tree is always read with this user's token first; it re-checks access, and its `version` keys
  // the cache for every other answer.
  const nodes = await client.get(
    'nodes',
    figmaPaths.nodes(fileKey, opts.url.nodeId),
    figmaNodesResponseSchema,
    {
      precheck: precheckNodes,
    },
  );
  if (!nodes) throw new FigmaFetchError('unavailable');
  const { version } = nodes;
  const selected = nodes.nodes[opts.url.nodeId]?.document;
  if (!selected) throw new FigmaFetchError('not_found');
  // A page link (a pasted file URL is `node-id=0-1`) stands for its main frame; the tree already holds it.
  const frame = selected.type === 'CANVAS' ? mainFrame(selected) : selected;
  if (!frame || !NODE_ID_RE.test(frame.id)) throw new FigmaFetchError('not_a_frame');
  const nodeId = frame.id;
  let cacheHits = 0;

  const cached = async <S extends z.ZodType>(
    kind: FigmaCacheKind,
    endpoint: FigmaEndpoint,
    cacheNodeId: string,
    schema: S,
    request: (c: FigmaClient) => Promise<z.infer<S> | null>,
    absent?: z.infer<S>,
  ): Promise<{ body: z.infer<S>; fromCache: boolean }> => {
    const key = { projectId, fileKey, version, nodeId: cacheNodeId, kind };
    const hit = await deps.cache.get(key);
    if (hit !== null) {
      const parsed = schema.safeParse(hit);
      if (parsed.success) {
        cacheHits++;
        return { body: parsed.data, fromCache: true };
      }
      log.warn({ endpoint }, 'figma cache row failed its schema; fetching again');
    }
    const body = (await request(client)) ?? absent;
    if (body === undefined || body === null) throw new FigmaFetchError('unavailable');
    await deps.cache.put(key, body);
    return { body, fromCache: false };
  };

  // Optional, like variables: a token without `library_content:read` (403), or a 400/404, means "no styles", cached
  // as an empty answer.
  const styles = await cached(
    'styles',
    'styles',
    '',
    figmaStylesResponseSchema,
    (c) =>
      c.get('styles', figmaPaths.styles(fileKey), figmaStylesResponseSchema, {
        absentOn: [400, 403, 404],
      }),
    { meta: { styles: [] } },
  );
  // Enterprise only: 403/404 means "not on this plan" and is cached as an empty answer, so a re-import of the same
  // version does not ask again.
  const variables = await cached(
    'variables',
    'variables',
    '',
    figmaLocalVariablesResponseSchema,
    (c) =>
      c.get('variables', figmaPaths.variables(fileKey), figmaLocalVariablesResponseSchema, {
        absentOn: [403, 404],
      }),
    { meta: { variables: {}, variableCollections: {} } },
  );

  const design = normalizeFigmaDesign({
    fileKey,
    nodeId,
    version,
    frame,
    styles: styles.body,
    variables: variables.body,
    limits: deps.limits,
    onTrim: (counts) => log.warn(counts, 'figma design trimmed to the caps'),
  });

  const fetchRenders = (c: FigmaClient) =>
    c.get('renders', figmaPaths.renders(fileKey, nodeId), figmaRendersResponseSchema);
  const fetchFills = (c: FigmaClient) =>
    c.get('image_fills', figmaPaths.imageFills(fileKey), figmaImageFillsResponseSchema);
  // Figma answers a render it could not make (a timeout on a big frame) with a non-2xx: go on without the render.
  // Not cached, so the next import asks again.
  const renders = await cached(
    'renders',
    'renders',
    nodeId,
    figmaRendersResponseSchema,
    fetchRenders,
  ).catch((err: unknown) => {
    if (err instanceof FigmaFetchError && err.code === 'unavailable') return null;
    throw err;
  });
  const fillRefs = design.images.filter((i) => i.role === 'fill').map((i) => i.ref);
  const fills = fillRefs.length
    ? await cached('image_fills', 'image_fills', '', figmaImageFillsResponseSchema, fetchFills)
    : null;

  const images = await importImages({
    log,
    deps,
    signal,
    deadlineAt,
    projectId,
    userId,
    jobId,
    fileKey,
    renderUrl: {
      url: renders?.body.images[nodeId] ?? null,
      fromCache: renders?.fromCache ?? false,
    },
    fillUrls: { urls: fills?.body.meta.images ?? {}, fromCache: fills?.fromCache ?? false },
    fillRefs,
    // Figma URLs expire: a cached URL that answers 403/404 is asked for once more, uncached.
    refetchRender: async () => (await fetchRenders(client))?.images[nodeId] ?? null,
    refetchFills: async () => (await fetchFills(client))?.meta.images ?? {},
  });

  // D29g: every section as code, so a custom one is built from the design instead of guessed. A failure leaves the
  // section without code (the follow-up then builds it from its texts) instead of failing the import.
  const urls = Object.fromEntries(
    Object.entries(images.fills).map(([ref, a]) => [ref, `/assets/${a.processedHash}.${a.ext}`]),
  );
  const nodesInOrder = selectSections(frame);
  // The space between a section and the one above (or the frame top): wrapper padding and gaps that were read through.
  const gapAbove = (i: number) => {
    const b = nodesInOrder[i]?.absoluteBoundingBox;
    const prev = i > 0 ? nodesInOrder[i - 1]!.absoluteBoundingBox : frame.absoluteBoundingBox;
    if (!b || !prev) return 0;
    return Math.max(0, i > 0 ? b.y - (prev.y + prev.height) : b.y - prev.y);
  };
  const at = (id: string) => nodesInOrder.findIndex((n) => n.id === id);
  const codes: Record<number, string> = {};
  for (const [i, s] of design.sections.entries()) {
    const start = at(s.nodeId);
    // The last section holds the merged trailing ones when the frame was over the cap.
    const group =
      i === design.sections.length - 1 ? nodesInOrder.slice(start) : [nodesInOrder[start]!];
    try {
      codes[s.index] = await sectionCode(group, {
        component: `CustomSection${s.index + 1}`,
        frameWidth: design.frame.width,
        images: urls,
        marginTop: gapAbove(start),
      });
    } catch (err) {
      log.warn({ section: s.index, err: errName(err) }, 'figma section code failed');
    }
  }

  log.info(
    {
      projectId,
      sections: design.sections.length,
      images: Object.keys(images.fills).length + (images.render ? 1 : 0),
      failedFills: fillRefs.length - Object.keys(images.fills).length,
      requests: client.calls,
      cacheHits,
    },
    'figma design fetched',
  );
  return { design, render: images.render, images: images.fills, codes };
}

type Failure = 'expired' | 'failed' | 'not_allowed';

async function importImages(a: {
  log: FigmaLog;
  deps: FigmaDeps;
  signal: AbortSignal;
  /** The import deadline on `deps.now`. */
  deadlineAt: number;
  projectId: string;
  userId: string;
  jobId: string;
  fileKey: string;
  renderUrl: { url: string | null; fromCache: boolean };
  fillUrls: { urls: Record<string, string>; fromCache: boolean };
  fillRefs: string[];
  refetchRender: () => Promise<string | null>;
  refetchFills: () => Promise<Record<string, string>>;
}): Promise<{ render: FigmaImageAsset | null; fills: Record<string, FigmaImageAsset> }> {
  const { deps, log, signal, projectId, jobId } = a;
  const root = path.join(deps.workspacesDir, '.figma');
  const dir = figmaJobDir(deps.workspacesDir, jobId);
  const hostDir = path.posix.join(deps.workspacesHostDir, '.figma', jobId);
  await mkdir(root, { recursive: true, mode: 0o700 });
  // The root must be a real directory: a symlink there would put downloads (and the bind source) elsewhere.
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory()) throw new FigmaFetchError('unavailable');
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { mode: 0o700 });

  let n = 0;
  const importOne = async (
    url: string | null | undefined,
    ref: string,
  ): Promise<FigmaImageAsset | Failure> => {
    if (signal.aborted) throw new FigmaFetchError('timeout');
    const allowed = allowedDownloadUrl(url);
    if (!allowed) return 'not_allowed';
    const name = `${n++}.img`; // never a Figma-supplied name
    let dl;
    try {
      dl = await downloadImage(allowed, path.join(dir, name), {
        fetch: deps.fetch,
        signal,
        timeoutMs: deps.limits.requestTimeoutMs,
        maxBytes: deps.limits.maxImageBytes,
      });
    } catch {
      throw new FigmaFetchError('timeout');
    }
    if (!dl.ok) {
      log.warn({ reason: dl.reason, status: dl.status }, 'figma image download failed');
      return dl.status === 403 || dl.status === 404 ? 'expired' : 'failed';
    }
    // The container run takes no abort signal, so its own timeout is cut to the time left: a container is killed
    // at the import deadline instead of overrunning it. Below MIN_PROCESS_MS left, no container is started.
    const left = a.deadlineAt - deps.now();
    if (left < MIN_PROCESS_MS) throw new FigmaFetchError('timeout');
    const out = await deps.processImage(
      projectId,
      path.posix.join(hostDir, name),
      Math.min(left, deps.processTimeoutMs),
    );
    if (!out.ok) {
      log.warn({ reason: out.reason }, 'figma image processing failed');
      return 'failed';
    }
    const ext = PROCESSED_IMAGE_EXT[out.processedMime as keyof typeof PROCESSED_IMAGE_EXT];
    const row = await deps.insertAsset({
      projectId,
      hash: dl.sha256,
      processedHash: out.processedHash,
      processedMime: out.processedMime,
      size: dl.size,
      filename: `figma-${ref}.${ext}`,
      path: figmaAssetPath(a.fileKey, ref),
      createdBy: a.userId,
    });
    // A re-import of the same bytes returns the existing row; its processed file is the one to reference.
    const mime = row.processedMime ?? out.processedMime;
    return {
      assetId: row.id,
      processedHash: row.processedHash ?? out.processedHash,
      ext: PROCESSED_IMAGE_EXT[mime as keyof typeof PROCESSED_IMAGE_EXT] ?? ext!,
    };
  };

  try {
    // No render (Figma made none, or it would not download or process): the import goes on without it, and the
    // outline call reads the text only. A URL off the allow-list still fails.
    let render: FigmaImageAsset | Failure | null = null;
    if (a.renderUrl.url !== null) {
      render = await importOne(a.renderUrl.url, 'render');
      if (render === 'expired' && a.renderUrl.fromCache) {
        const fresh = await a.refetchRender();
        render = fresh === null ? null : await importOne(fresh, 'render');
      }
      if (render === 'not_allowed') throw new FigmaFetchError('invalid_response');
    }
    if (typeof render === 'string' || render === null) {
      log.warn({ render: render ?? 'none' }, 'figma render omitted');
      render = null;
    }

    const fills: Record<string, FigmaImageAsset> = {};
    const expired: string[] = [];
    for (const ref of a.fillRefs) {
      const r = await importOne(a.fillUrls.urls[ref], ref);
      if (typeof r !== 'string') fills[ref] = r;
      else if (r === 'expired') expired.push(ref);
    }
    if (expired.length && a.fillUrls.fromCache) {
      const fresh = await a.refetchFills();
      for (const ref of expired) {
        const r = await importOne(fresh[ref], ref);
        if (typeof r !== 'string') fills[ref] = r;
      }
    }
    const failed = a.fillRefs.length - Object.keys(fills).length;
    if (failed) log.warn({ failed, total: a.fillRefs.length }, 'figma image fills omitted');
    return { render, fills };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

import { desc, eq } from 'drizzle-orm';
import {
  briefs,
  insertFigmaImport,
  insertPageSpec,
  pageSpecs,
  projects,
  runs,
} from '@page-flow/db';
import {
  ASSETS_MANIFEST_PREFIX,
  FIGMA_LIMITS,
  figmaDesignSchema,
  figmaImportRunInputSchema,
  parseFigmaUrl,
  PROCESSED_IMAGE_EXT,
  SHA256_HEX_RE,
  type RunEvent,
} from '@page-flow/shared';
import { env } from '../env.js';
import {
  fetchFigmaDesign,
  FigmaFetchError,
  FIGMA_FETCH_MESSAGES,
  type FigmaImageAsset,
} from '../figma/index.js';
import type { Ctx } from '../jobs/run.js';
import { loadCatalog } from '../kit/catalog.js';
import { FIGMA_IMPORT_MESSAGES, figmaCustomSections, mapFigmaDesign } from './figma-map.js';
import { recordLlmCall, runBudget, RUN_TIME_LIMIT_MS } from './loop.js';
import { resolveModel } from './models.js';
import { loadTokens, type Caller } from './plan.js';
import { readManifestAsset } from '../workspace/assets.js';

export {
  checkFigmaOutline,
  designColors,
  FIGMA_IMPORT_MESSAGES,
  figmaAssetUrl,
  figmaCustomSections,
  mapFigmaDesign,
} from './figma-map.js';

type Run = typeof runs.$inferSelect;

/**
 * The render's processed bytes, read with the manifest checks (regular file, no symlink, same inode, size cap,
 * sha256): every `process` container of the project can write `processed/<projectId>/`. Any failure is fixed text.
 */
export async function readFigmaRender(
  assetsDir: string,
  projectId: string,
  render: FigmaImageAsset,
): Promise<{ data: Uint8Array; mediaType: string }> {
  const mime = Object.entries(PROCESSED_IMAGE_EXT).find(([, e]) => e === render.ext)?.[0];
  if (!SHA256_HEX_RE.test(render.processedHash) || !mime)
    throw new Error(FIGMA_IMPORT_MESSAGES.renderUnreadable);
  const bytes = await readManifestAsset({
    assetsDir,
    projectId,
    manifestPath: `${ASSETS_MANIFEST_PREFIX}${render.processedHash}.${render.ext}`,
    hash: render.processedHash,
    maxBytes: FIGMA_LIMITS.maxImageBytes,
  }).catch(() => {
    throw new Error(FIGMA_IMPORT_MESSAGES.renderUnreadable);
  });
  return { data: bytes, mediaType: mime };
}

/** Figma import run (D29): a Figma frame to a `proposed` page spec plus its `figma_imports` row. */
export async function runFigmaImport(opts: {
  ctx: Ctx;
  run: Run;
  emit: (e: RunEvent) => Promise<unknown>;
  signal: AbortSignal;
  /** Names the fetch's per-job image folder. */
  jobId: string;
}): Promise<{ specId: string; importId: string }> {
  const { ctx, run, emit } = opts;
  const { db, log } = ctx;
  const input = figmaImportRunInputSchema.safeParse(run.input);
  const url = input.success ? parseFigmaUrl(input.data.url) : null;
  if (!input.success || !url || !run.createdBy) throw new Error(FIGMA_IMPORT_MESSAGES.invalidInput);

  const [project] = await db
    .select({ kitVersion: projects.kitVersion })
    .from(projects)
    .where(eq(projects.id, run.projectId));
  if (!project) throw new Error('The project no longer exists.');
  const [brief] = await db
    .select({ id: briefs.id })
    .from(briefs)
    .where(eq(briefs.projectId, run.projectId))
    .orderBy(desc(briefs.revision))
    .limit(1);
  const catalog = await loadCatalog(project.kitVersion);
  const kit = await loadTokens(project.kitVersion);
  // Resolved before the fetch, so a missing key fails before any Figma call.
  const vision = await resolveModel(db, 'vision', { userId: run.createdBy, emit });
  const planner = await resolveModel(db, 'planner', { userId: run.createdBy, emit });
  await db
    .update(runs)
    .set({ model: `${planner.record.provider}/${planner.record.modelId}` })
    .where(eq(runs.id, run.id));

  const signal = AbortSignal.any([AbortSignal.timeout(RUN_TIME_LIMIT_MS), opts.signal]);
  const fetched = await fetchFigmaDesign(ctx, {
    projectId: run.projectId,
    userId: run.createdBy,
    url,
    jobId: opts.jobId,
    signal,
  }).catch((err: unknown) => {
    if (err instanceof FigmaFetchError) throw new Error(err.message);
    log.error({ runId: run.id, name: (err as Error).name }, 'figma fetch failed');
    throw new Error(FIGMA_IMPORT_MESSAGES.fetchFailed);
  });
  if (fetched.design.sections.length > FIGMA_LIMITS.maxSections)
    throw new Error(FIGMA_FETCH_MESSAGES.too_large);
  const parsed = figmaDesignSchema.safeParse(fetched.design);
  if (
    !parsed.success ||
    new Set(parsed.data.sections.map((s) => s.index)).size !== parsed.data.sections.length
  )
    throw new Error(FIGMA_FETCH_MESSAGES.invalid_response);
  const design = parsed.data;
  const render = fetched.render
    ? await readFigmaRender(env.ASSETS_DIR, run.projectId, fetched.render)
    : null;

  let tokens = 0;
  let cost = 0;
  const caller = (record: typeof vision.record, model: typeof vision.model): Caller => ({
    model,
    onUsage: async (usage, latencyMs) => {
      const used = await recordLlmCall(db, { runId: run.id, record, usage, latencyMs });
      tokens += used.tokens;
      cost += used.cost;
      return used;
    },
  });
  const { spec, mapping } = await mapFigmaDesign({
    outlineModel: caller(vision.record, vision.model),
    sectionModel: caller(planner.record, planner.model),
    catalog,
    kit,
    design,
    images: fetched.images,
    render,
    tokens: input.data.tokens,
    emit,
    log,
    signal,
    maxCalls: run.maxSteps ?? undefined,
    budget: runBudget(run),
  });

  // Query errors quote their params, which hold the spec and the mapping.
  const saveFailed = (what: string) => (err: unknown) => {
    log.error({ runId: run.id, name: (err as Error).name }, `${what} insert failed`);
    throw new Error(FIGMA_IMPORT_MESSAGES.saveFailed);
  };
  const saved = await insertPageSpec(db, {
    projectId: run.projectId,
    briefId: brief?.id ?? null,
    spec,
  }).catch(saveFailed('page spec'));
  const imported = await insertFigmaImport(db, {
    projectId: run.projectId,
    runId: run.id,
    pageSpecId: saved.id,
    fileKey: design.fileKey,
    nodeId: design.nodeId,
    version: design.version,
    mapping,
    customSections: figmaCustomSections(design, mapping, fetched.images, fetched.codes),
    renderAssetId: fetched.render?.assetId ?? null,
    createdBy: run.createdBy,
  }).catch(async (err: unknown) => {
    // A spec without its mapping would show as an ordinary plan; drop it so the import fails as a whole.
    await db
      .delete(pageSpecs)
      .where(eq(pageSpecs.id, saved.id))
      .catch(() => undefined);
    return saveFailed('figma import')(err);
  });
  ctx.log.info(
    {
      runId: run.id,
      specId: saved.id,
      importId: imported.id,
      sections: mapping.sections.length,
      kitSections: spec.sections.length,
      tokens,
      cost,
    },
    'figma import done',
  );
  return { specId: saved.id, importId: imported.id };
}

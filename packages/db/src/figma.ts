// Figma import (D29). Every helper is scoped by the projectId it is given; ids from elsewhere (spec, run, asset) are
// checked to belong to that project, because the foreign keys alone accept any project's row.
import {
  FIGMA_ASSET_PATH_RE,
  figmaCustomSectionsSchema,
  figmaDesignSchema,
  figmaMappingSchema,
  PROCESSED_IMAGE_EXT,
  SHA256_HEX_RE,
  type FigmaCacheKind,
  type FigmaCustomSections,
  type FigmaMapping,
} from '@page-flow/shared';
import { and, desc, eq, isNull, lt, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { assets, figmaCache, figmaImports, pageSpecs, runs } from './schema.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export type FigmaImportRow = {
  id: string;
  projectId: string;
  runId: string | null;
  pageSpecId: string | null;
  fileKey: string;
  nodeId: string;
  version: string;
  mapping: FigmaMapping;
  /** D29g: the custom sections' data for the follow-up edit run (re-parsed). */
  customSections: FigmaCustomSections;
  renderAssetId: string | null;
  customRunId: string | null;
  createdBy: string | null;
  createdAt: Date;
};

const fileKeySchema = figmaDesignSchema.shape.fileKey;

async function assertRunInProject(tx: Tx | Db, projectId: string, runId: string): Promise<void> {
  const [run] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.projectId, projectId)));
  if (!run) throw new Error(`Run ${runId} is not in project ${projectId}`);
}

/**
 * Inserts the `figma_imports` row for a finished mapping. Re-parses `mapping` (it comes from a model) and
 * `customSections`, and throws, writing nothing, when the custom sections are not exactly the mapping's custom ones
 * or the spec, run or render asset is not in `projectId`.
 */
export async function insertFigmaImport(
  db: Db,
  input: {
    projectId: string;
    runId: string | null;
    pageSpecId: string;
    fileKey: string;
    nodeId: string;
    version: string;
    mapping: FigmaMapping;
    customSections: FigmaCustomSections;
    renderAssetId: string | null;
    createdBy: string | null;
  },
): Promise<{ id: string }> {
  const mapping = figmaMappingSchema.parse(input.mapping);
  const customSections = figmaCustomSectionsSchema.parse(input.customSections);
  const customIndexes = mapping.sections
    .filter((s) => s.target.kind === 'custom')
    .map((s) => s.index);
  if (
    customIndexes.length !== customSections.length ||
    customSections.some((c, i) => c.index !== customIndexes[i])
  )
    throw new Error('Figma custom sections do not match the mapping');
  const fileKey = fileKeySchema.parse(input.fileKey);
  const { projectId, runId, pageSpecId, renderAssetId } = input;
  return db.transaction(async (tx) => {
    // FOR SHARE keeps the spec from being deleted between this check and the insert.
    const [spec] = await tx
      .select({ id: pageSpecs.id })
      .from(pageSpecs)
      .where(and(eq(pageSpecs.id, pageSpecId), eq(pageSpecs.projectId, projectId)))
      .for('share');
    if (!spec) throw new Error(`Page spec ${pageSpecId} is not in project ${projectId}`);
    if (runId) await assertRunInProject(tx, projectId, runId);
    if (renderAssetId) {
      const [asset] = await tx
        .select({ id: assets.id })
        .from(assets)
        .where(and(eq(assets.id, renderAssetId), eq(assets.projectId, projectId)));
      if (!asset) throw new Error(`Asset ${renderAssetId} is not in project ${projectId}`);
    }
    const [row] = await tx
      .insert(figmaImports)
      .values({
        projectId,
        runId,
        pageSpecId,
        fileKey,
        nodeId: input.nodeId,
        version: input.version,
        mapping,
        customSections,
        renderAssetId,
        createdBy: input.createdBy,
      })
      .returning({ id: figmaImports.id });
    return row!;
  });
}

const toImport = (r: typeof figmaImports.$inferSelect): FigmaImportRow => ({
  ...r,
  mapping: figmaMappingSchema.parse(r.mapping),
  customSections: figmaCustomSectionsSchema.parse(r.customSections),
});

/** The project's newest import, or null. */
export async function readLatestFigmaImport(
  db: Db,
  projectId: string,
): Promise<FigmaImportRow | null> {
  const [row] = await db
    .select()
    .from(figmaImports)
    .where(eq(figmaImports.projectId, projectId))
    .orderBy(desc(figmaImports.createdAt), desc(figmaImports.id))
    .limit(1);
  return row ? toImport(row) : null;
}

/** The import that produced `specId`, or null (also when the spec is another project's). */
export async function readFigmaImportBySpec(
  db: Db,
  projectId: string,
  specId: string,
): Promise<FigmaImportRow | null> {
  const [row] = await db
    .select()
    .from(figmaImports)
    .where(and(eq(figmaImports.projectId, projectId), eq(figmaImports.pageSpecId, specId)));
  return row ? toImport(row) : null;
}

/**
 * D29g: records the follow-up edit run. False when the import is not in the project, or, with `onlyIfUnset`, when it
 * already has one; throws for a foreign run. Pass the transaction that inserted the run: with `onlyIfUnset` the
 * conditional update takes the row lock, so a concurrent caller waits and then sees the run already set.
 */
export async function setFigmaImportCustomRun(
  db: Db | Tx,
  projectId: string,
  importId: string,
  runId: string,
  opts: { onlyIfUnset?: boolean } = {},
): Promise<boolean> {
  await assertRunInProject(db, projectId, runId);
  const updated = await db
    .update(figmaImports)
    .set({ customRunId: runId })
    .where(
      and(
        eq(figmaImports.id, importId),
        eq(figmaImports.projectId, projectId),
        opts.onlyIfUnset ? isNull(figmaImports.customRunId) : undefined,
      ),
    )
    .returning({ id: figmaImports.id });
  return updated.length > 0;
}

/** D29g: forgets a follow-up run that could not be queued, so a later generate of the spec may start one. */
export async function clearFigmaImportCustomRun(
  db: Db,
  projectId: string,
  importId: string,
  runId: string,
): Promise<boolean> {
  const updated = await db
    .update(figmaImports)
    .set({ customRunId: null })
    .where(
      and(
        eq(figmaImports.id, importId),
        eq(figmaImports.projectId, projectId),
        eq(figmaImports.customRunId, runId),
      ),
    )
    .returning({ id: figmaImports.id });
  return updated.length > 0;
}

/** `nodeId` is '' for file-level answers (styles, variables, image fills). */
export type FigmaCacheKey = {
  projectId: string;
  fileKey: string;
  version: string;
  nodeId: string;
  kind: FigmaCacheKind;
};

const cacheWhere = (k: FigmaCacheKey) =>
  and(
    eq(figmaCache.projectId, k.projectId),
    eq(figmaCache.fileKey, k.fileKey),
    eq(figmaCache.version, k.version),
    eq(figmaCache.nodeId, k.nodeId),
    eq(figmaCache.kind, k.kind),
  );

/**
 * The cached body, or null. The caller re-parses it with the kind's schema and only uses it after reading the file's
 * current version with the run creator's own token (D29d).
 */
export async function getFigmaCache(db: Db, key: FigmaCacheKey): Promise<unknown> {
  const [row] = await db.select({ body: figmaCache.body }).from(figmaCache).where(cacheWhere(key));
  return row ? row.body : null;
}

/** Stores a validated answer. A row for the same key is kept as is (same file version, same answer). */
export async function putFigmaCache(db: Db, key: FigmaCacheKey, body: unknown): Promise<void> {
  await db
    .insert(figmaCache)
    .values({ ...key, body })
    .onConflictDoNothing();
}

/** Deletes cache rows created before `olderThan` (the `prune` job, 30 days); returns how many. */
export async function pruneFigmaCache(db: Db, olderThan: Date): Promise<number> {
  const gone = await db
    .delete(figmaCache)
    .where(lt(figmaCache.createdAt, olderThan))
    .returning({ projectId: figmaCache.projectId });
  return gone.length;
}

export type FigmaAssetRow = typeof assets.$inferSelect;

/**
 * Inserts a `ready` asset with `source = 'figma'` for processed Figma image bytes (D29e). `hash` is the downloaded
 * bytes' sha256 and `path` the `figma:<fileKey>/<ref>` marker (figmaAssetPath). A second insert of the same `hash` in
 * the project returns the existing row unchanged.
 */
export async function insertFigmaAsset(
  db: Db,
  input: {
    projectId: string;
    hash: string;
    processedHash: string;
    processedMime: string;
    size: number;
    filename: string;
    path: string;
    createdBy?: string | null;
  },
): Promise<FigmaAssetRow> {
  const { projectId, hash, processedHash, processedMime, path } = input;
  if (!SHA256_HEX_RE.test(hash) || !SHA256_HEX_RE.test(processedHash))
    throw new Error('Figma asset hashes must be sha256 hex');
  if (!Object.hasOwn(PROCESSED_IMAGE_EXT, processedMime))
    throw new Error('Figma asset has an unsupported processed mime');
  if (!FIGMA_ASSET_PATH_RE.test(path)) throw new Error('Figma asset path is not a figma: marker');
  if (!Number.isInteger(input.size) || input.size < 0)
    throw new Error('Figma asset size is invalid');
  const [inserted] = await db
    .insert(assets)
    .values({
      projectId,
      hash,
      size: input.size,
      mime: processedMime,
      filename: input.filename.slice(0, 255),
      path,
      source: 'figma',
      status: 'ready',
      processedHash,
      processedMime,
      createdBy: input.createdBy ?? null,
    })
    .onConflictDoNothing({
      target: [assets.projectId, assets.hash],
      where: sql`${assets.source} = 'figma'`,
    })
    .returning();
  if (inserted) return inserted;
  const [existing] = await db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.hash, hash), eq(assets.source, 'figma')));
  if (!existing) throw new Error('Figma asset insert conflicted but no row was found');
  return existing;
}

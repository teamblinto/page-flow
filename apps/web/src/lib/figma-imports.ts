import { readLatestFigmaImport, type FigmaImportRow } from '@page-flow/db';
import type { FigmaMapping } from '@page-flow/shared';
import { route } from './api';
import { getDb } from './db';

/** The answer of `GET /api/projects/:id/figma-imports/latest` (and the project page's server props). */
export type FigmaImportView = {
  id: string;
  specId: string | null;
  fileKey: string;
  nodeId: string;
  version: string;
  createdAt: string;
  renderAssetId: string | null;
  mapping: FigmaMapping;
  customRunId: string | null;
};

/** Only these fields leave the server; run and creator ids stay in the DB. */
export const figmaImportView = (r: FigmaImportRow): FigmaImportView => ({
  id: r.id,
  specId: r.pageSpecId,
  fileKey: r.fileKey,
  nodeId: r.nodeId,
  version: r.version,
  createdAt: r.createdAt.toISOString(),
  renderAssetId: r.renderAssetId,
  mapping: r.mapping,
  customRunId: r.customRunId,
});

// Lives here, not in route.ts, so tests can import it without the `@/` alias.
/** `GET /api/projects/:id/figma-imports/latest`: the project's newest import, or `{ import: null }`. */
export const getLatestFigmaImport = route({ minRole: 'viewer' }, async ({ params }) => {
  const row = await readLatestFigmaImport(getDb(), params.id!);
  return Response.json({ import: row ? figmaImportView(row) : null });
});

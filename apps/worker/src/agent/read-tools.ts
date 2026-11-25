import { tool, type ToolSet } from 'ai';
import { and, asc, eq, isNotNull } from 'drizzle-orm';
import { z } from 'zod';
import { assets, type Db } from '@page-flow/db';
import { loadCatalog } from '../kit/catalog.js';

// The extensions asset-process writes processed images under (jobs/asset-process.ts).
const IMAGE_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/** Read-only tools over the project's pinned kit catalogue and its own processed assets. */
export function createReadTools(opts: { db: Db; projectId: string; kitVersion: string }): ToolSet {
  const { db, projectId, kitVersion } = opts;

  return {
    get_catalog: tool({
      description:
        'List the lp-kit components available to this project, with when to use each. Use get_component for props.',
      inputSchema: z.object({}),
      execute: async () => {
        const catalog = await loadCatalog(kitVersion);
        return {
          kitVersion: catalog.kitVersion,
          components: catalog.components.map(({ name, whenToUse }) => ({ name, whenToUse })),
        };
      },
    }),
    get_component: tool({
      description: 'Get one lp-kit component: its props JSON Schema and example props.',
      inputSchema: z.object({ name: z.string().min(1).max(100) }),
      execute: async ({ name }) => {
        const component = (await loadCatalog(kitVersion)).components.find((c) => c.name === name);
        if (!component) throw new Error(`unknown component: ${name}; call get_catalog for names`);
        return component;
      },
    }),
    list_assets: tool({
      description:
        "List this project's uploaded images. Reference an image in code by its path without the public/ prefix, e.g. /assets/<hash>.png.",
      inputSchema: z.object({}),
      execute: async () => {
        // Scoped to this run's project; only processed images can appear in a version manifest (D20).
        const rows = await db
          .select({
            hash: assets.processedHash,
            mime: assets.processedMime,
            filename: assets.filename,
            size: assets.size,
          })
          .from(assets)
          .where(
            and(
              eq(assets.projectId, projectId),
              eq(assets.status, 'ready'),
              isNotNull(assets.processedHash),
            ),
          )
          .orderBy(asc(assets.createdAt));
        return {
          assets: rows.flatMap(({ hash, mime, filename, size }) => {
            const ext = mime ? IMAGE_EXT[mime] : undefined;
            return ext ? [{ path: `public/assets/${hash}.${ext}`, filename, mime, size }] : [];
          }),
        };
      },
    }),
  };
}

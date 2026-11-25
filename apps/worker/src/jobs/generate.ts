import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import { createVersion, pageSpecs, type runs } from '@page-flow/db';
import { pageSpecSchema } from '@page-flow/shared';
import { renderPage } from '../generate/render.js';
import { loadCatalog } from '../kit/catalog.js';
import type { Ctx } from './run.js';

/** Where the worker image copies `infra/project-template` (D3). */
export const TEMPLATE_DIR = '/opt/page-flow/project-template';

/** Template files keyed by project-relative POSIX path, with the project's exact kit version in package.json. */
export async function readTemplate(dir: string, kitVersion: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const abs = path.join(e.parentPath, e.name);
    const rel = path.relative(dir, abs).split(path.sep).join('/');
    const text = await readFile(abs, 'utf8');
    files.set(rel, rel === 'package.json' ? text.replaceAll('{{kitVersion}}', kitVersion) : text);
  }
  return files;
}

/** Generate run: the project's latest approved page spec plus the template become a new version. */
export async function runGenerate(opts: {
  ctx: Ctx;
  run: typeof runs.$inferSelect;
  kitVersion: string;
  templateDir: string;
}): Promise<{ id: string; number: number }> {
  const { ctx, run, kitVersion } = opts;
  const [row] = await ctx.db
    .select({ plan: pageSpecs.plan })
    .from(pageSpecs)
    .where(and(eq(pageSpecs.projectId, run.projectId), eq(pageSpecs.status, 'approved')))
    .orderBy(desc(pageSpecs.approvedAt))
    .limit(1);
  if (!row) throw new Error('Approve a page plan before generating.');
  const spec = pageSpecSchema.safeParse(row.plan);
  if (!spec.success) throw new Error('The approved page plan is invalid; plan the page again.');

  // loadCatalog checks kitVersion first, so it is a safe value to write into package.json.
  const catalog = await loadCatalog(kitVersion);
  const page = await renderPage(spec.data, catalog).catch((err: unknown) => {
    // Prettier and Zod put code frames and values after the first line; keep spec content out of run events.
    throw new Error(
      `Could not render the page: ${(err instanceof Error ? err.message : String(err)).split('\n')[0]}`,
    );
  });
  const files = new Map([...(await readTemplate(opts.templateDir, kitVersion)), ...page]);
  return createVersion(ctx.db, {
    projectId: run.projectId,
    files,
    source: 'generate',
    summary: 'Generated from the approved page plan',
    authorId: run.createdBy,
  });
}

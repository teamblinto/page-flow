import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import { createVersion, pageSpecs, readFigmaImportBySpec, type runs } from '@page-flow/db';
import { pageSpecSchema } from '@page-flow/shared';
import { renderPage } from '../generate/render.js';
import { loadCatalog } from '../kit/catalog.js';
import type { Ctx } from './run.js';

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
}): Promise<{ id: string; number: number; specId: string }> {
  const { ctx, run, kitVersion } = opts;
  const [row] = await ctx.db
    .select({ id: pageSpecs.id, plan: pageSpecs.plan })
    .from(pageSpecs)
    .where(and(eq(pageSpecs.projectId, run.projectId), eq(pageSpecs.status, 'approved')))
    .orderBy(desc(pageSpecs.approvedAt))
    .limit(1);
  if (!row) throw new Error('Approve a page plan before generating.');
  const spec = pageSpecSchema.safeParse(row.plan);
  if (!spec.success) throw new Error('The approved page plan is invalid; plan the page again.');

  // loadCatalog checks kitVersion first, so it is a safe value to write into package.json.
  const catalog = await loadCatalog(kitVersion);
  // D29g: the custom sections a Figma import translated from the design are written as they are; the follow-up edit
  // run builds only those without code.
  const imp = await readFigmaImportBySpec(ctx.db, run.projectId, row.id);
  const custom = (imp?.customSections ?? []).flatMap((c) =>
    c.code === undefined
      ? []
      : [{ index: c.index, after: c.insertAfter?.position ?? null, code: c.code }],
  );
  const page = await renderPage(spec.data, catalog, custom).catch((err: unknown) => {
    // Prettier and Zod put code frames and values after the first line; keep spec content out of run events.
    throw new Error(
      `Could not render the page: ${(err instanceof Error ? err.message : String(err)).split('\n')[0]}`,
    );
  });
  const files = new Map([...(await readTemplate(opts.templateDir, kitVersion)), ...page]);
  const version = await createVersion(ctx.db, {
    projectId: run.projectId,
    files,
    source: 'generate',
    summary: 'Generated from the approved page plan',
    authorId: run.createdBy,
    // D24: the page carries exactly the uploaded images its sources reference.
    assetsFromSources: true,
  });
  // The spec is returned so the run can queue the D29g follow-up for an imported one.
  return { ...version, specId: row.id };
}

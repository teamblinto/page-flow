import { lstat, readdir, readlink, rm } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, gt, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  deployments,
  projects,
  pruneFigmaCache,
  runEvents,
  shareLinks,
  versions,
} from '@page-flow/db';
import { FIGMA_LIMITS, SLUG_REGEX } from '@page-flow/shared';
import { env } from '../env.js';
import type { Ctx } from './run.js';

export const PRUNE_AGE_MS = 30 * 86_400_000;
/** Twice the import cap: no running import still owns a `.figma/<jobId>/` folder this old. */
export const FIGMA_JOB_DIR_MAX_AGE_MS = 2 * FIGMA_LIMITS.importTimeoutMs;

/**
 * D17: delete run_events and preview builds older than 30 days (D12 keeps builds a live share link points at), and
 * Figma cache rows of the same age (D29d), and the per-job Figma download folders a crashed worker left behind.
 */
export async function handlePrune(ctx: Ctx, now = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - PRUNE_AGE_MS);
  const events = await ctx.db.delete(runEvents).where(lt(runEvents.createdAt, cutoff));
  const figmaCache = await pruneFigmaCache(ctx.db, cutoff);
  const builds = await prunePreviews(ctx, cutoff, now);
  const figmaJobDirs = await pruneFigmaJobDirs(env.WORKSPACES_DIR, now.getTime()).catch(
    (err: unknown) => {
      ctx.log.error({ name: err instanceof Error ? err.name : typeof err }, 'prune: figma folders');
      return 0;
    },
  );
  ctx.log.info(
    { runEvents: events.rowCount ?? 0, figmaCache, builds, figmaJobDirs },
    'prune finished',
  );
}

/**
 * Removes the entries of `${workspacesDir}/.figma/` (fetch.ts removes its own folder in `finally`, which a crash
 * skips) whose mtime is older than FIGMA_JOB_DIR_MAX_AGE_MS. Never follows a symlink: a `.figma` that is not a real
 * directory is left alone, and a symlink entry is removed itself (`rm` lstat's every path, also inside folders).
 */
export async function pruneFigmaJobDirs(workspacesDir: string, now: number): Promise<number> {
  const root = path.join(workspacesDir, '.figma');
  const rootStat = await lstat(root).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (!rootStat?.isDirectory()) return 0;
  let removed = 0;
  for (const name of await readdir(root)) {
    const entry = path.join(root, name);
    const st = await lstat(entry).catch(() => null);
    if (!st || now - st.mtimeMs <= FIGMA_JOB_DIR_MAX_AGE_MS) continue;
    // `.figma` swapped for a symlink since the listing would put `entry` outside it.
    const again = await lstat(root).catch(() => null);
    if (!again?.isDirectory() || again.ino !== rootStat.ino || again.dev !== rootStat.dev) break;
    await rm(entry, { recursive: st.isDirectory(), force: true });
    removed++;
  }
  return removed;
}

async function prunePreviews(ctx: Ctx, cutoff: Date, now: Date): Promise<number> {
  const newer = alias(deployments, 'newer');
  const candidates = await ctx.db
    .select({
      id: deployments.id,
      projectId: deployments.projectId,
      slug: projects.slug,
      number: versions.number,
    })
    .from(deployments)
    .innerJoin(projects, eq(projects.id, deployments.projectId))
    .innerJoin(
      versions,
      and(eq(versions.id, deployments.versionId), eq(versions.projectId, deployments.projectId)),
    )
    .where(
      and(
        eq(deployments.status, 'ready'),
        eq(deployments.pinned, false),
        lt(deployments.createdAt, cutoff),
        // D12: a link that is neither revoked nor expired keeps its version's build.
        sql`not exists (${ctx.db
          .select({ one: sql`1` })
          .from(shareLinks)
          .where(
            and(
              eq(shareLinks.projectId, deployments.projectId),
              eq(shareLinks.versionId, deployments.versionId),
              isNull(shareLinks.revokedAt),
              gt(shareLinks.expiresAt, now),
            ),
          )})`,
        // A recent rebuild of the same version wrote to the same directory.
        sql`not exists (${ctx.db
          .select({ one: sql`1` })
          .from(newer)
          .where(
            and(
              eq(newer.projectId, deployments.projectId),
              eq(newer.versionId, deployments.versionId),
              inArray(newer.status, ['queued', 'building', 'ready']),
              gte(newer.createdAt, cutoff),
            ),
          )})`,
      ),
    );

  const root = path.resolve(env.PREVIEWS_DIR);
  const currentBySlug = new Map<string, number | null>();
  let pruned = 0;
  for (const c of candidates) {
    // The directory comes from the slug and number, never deployments.path, and must sit directly under root.
    if (!SLUG_REGEX.test(c.slug) || !Number.isInteger(c.number) || c.number < 1) {
      ctx.log.warn({ deploymentId: c.id }, 'prune: skipped a build with an invalid slug or number');
      continue;
    }
    const dir = path.resolve(root, c.slug, String(c.number));
    if (path.relative(root, dir) !== path.join(c.slug, String(c.number))) continue;

    if (!currentBySlug.has(c.slug)) {
      const link = await readlink(path.join(root, c.slug, 'current')).catch(() => null);
      currentBySlug.set(c.slug, link !== null && /^\d+$/.test(link) ? Number(link) : null);
    }
    const current = currentBySlug.get(c.slug);
    // Unknown current target: delete nothing in this project rather than risk the live build.
    if (current === null) {
      ctx.log.warn({ projectId: c.projectId }, 'prune: current link unreadable, project skipped');
      continue;
    }
    if (c.number === current) continue;

    await rm(dir, { recursive: true, force: true });
    // Marked only after the files are gone, so an interrupted run is finished by the next one.
    await ctx.db
      .update(deployments)
      .set({ status: 'pruned' })
      .where(
        and(
          eq(deployments.id, c.id),
          eq(deployments.projectId, c.projectId),
          eq(deployments.status, 'ready'),
        ),
      );
    pruned++;
  }
  return pruned;
}

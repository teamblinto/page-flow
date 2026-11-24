import { randomUUID } from 'node:crypto';
import {
  acquireProjectLease,
  createVersion,
  readVersionFiles,
  releaseProjectLease,
  versions,
  type Db,
} from '@page-flow/db';
import { and, desc, eq } from 'drizzle-orm';
import { HttpError } from './api';

const RESTORE_LEASE_MS = 60_000;
const ASSETS_PREFIX = 'public/assets/';

/** Writes version `number` again as a new `restore` version under the project lease; 409 `project_busy` if held. */
export async function restoreVersion(
  db: Db,
  { projectId, number, userId }: { projectId: string; number: number; userId: string },
): Promise<{ id: string; number: number }> {
  // Unique per request: the lease is re-entrant for the same writer.
  const writer = `restore:${userId}:${randomUUID()}`;
  if (!(await acquireProjectLease(db, { projectId, writer, ttlMs: RESTORE_LEASE_MS })))
    throw new HttpError(409, 'project_busy');
  try {
    const [target] = await db
      .select({ id: versions.id })
      .from(versions)
      .where(and(eq(versions.projectId, projectId), eq(versions.number, number)));
    if (!target) throw new HttpError(404, 'not_found');
    const { files, assets } = await readVersionFiles(db, { projectId, versionId: target.id });
    // createVersion carries the latest manifest forward, so drop every source path the target lacks.
    const [latest] = await db
      .select({ manifest: versions.manifest })
      .from(versions)
      .where(eq(versions.projectId, projectId))
      .orderBy(desc(versions.number))
      .limit(1);
    // How assets enter a manifest is an open owner gap, so refuse rather than silently drop one.
    if (assets.some((p) => !(p in latest!.manifest)))
      throw new HttpError(409, 'restore_assets_missing');
    const removed = Object.keys(latest!.manifest).filter(
      (p) => !p.startsWith(ASSETS_PREFIX) && !files.has(p),
    );
    return await createVersion(db, {
      projectId,
      files,
      removed,
      source: 'restore',
      summary: `Restored version ${number}`,
      authorId: userId,
    });
  } finally {
    await releaseProjectLease(db, { projectId, writer });
  }
}

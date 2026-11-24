// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acquireProjectLease,
  createDb,
  createVersion,
  projectState,
  projects,
  releaseProjectLease,
  user,
  versions,
} from '@page-flow/db';
import { restoreVersion } from './restore';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('restoreVersion', () => {
  const { db, pool } = createDb(url ?? '');
  const userId = randomUUID();
  let projectId = '';

  const versionCount = async () =>
    (await db.select().from(versions).where(eq(versions.projectId, projectId))).length;

  beforeAll(async () => {
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
    const [p] = await db
      .insert(projects)
      .values({ slug: `r-${userId.slice(0, 8)}`, name: 'R', ownerId: userId, kitVersion: '0.0.0' })
      .returning();
    projectId = p!.id;
    await db.insert(projectState).values({ projectId });
    const base = { projectId, authorId: userId, summary: 's' } as const;
    await createVersion(db, {
      ...base,
      source: 'generate',
      files: new Map([
        ['a.ts', 'a1'],
        ['b.ts', 'b1'],
      ]),
    });
    await createVersion(db, {
      ...base,
      source: 'ai_run',
      files: new Map([
        ['a.ts', 'a2'],
        ['c.ts', 'c2'],
      ]),
    });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('returns 409 project_busy and adds no version while an AI run holds the lease', async () => {
    const writer = `run:${randomUUID()}`;
    expect(await acquireProjectLease(db, { projectId, writer, ttlMs: 60_000 })).toBe(true);
    const before = await versionCount();
    await expect(restoreVersion(db, { projectId, number: 1, userId })).rejects.toMatchObject({
      status: 409,
      code: 'project_busy',
    });
    expect(await versionCount()).toBe(before);
    await releaseProjectLease(db, { projectId, writer });
  });

  it('returns 404 for a missing version and releases the lease', async () => {
    await expect(restoreVersion(db, { projectId, number: 99, userId })).rejects.toMatchObject({
      status: 404,
    });
    const [state] = await db
      .select()
      .from(projectState)
      .where(eq(projectState.projectId, projectId));
    expect(state!.writer).toBeNull();
  });

  it('creates a new version equal to the target and points base_version_id at it', async () => {
    const restored = await restoreVersion(db, { projectId, number: 1, userId });
    expect(restored.number).toBe(3);

    const rows = await db.select().from(versions).where(eq(versions.projectId, projectId));
    const v1 = rows.find((r) => r.number === 1)!;
    const v3 = rows.find((r) => r.number === 3)!;
    expect(v3.source).toBe('restore');
    expect(v3.manifest).toEqual(v1.manifest);

    const [state] = await db
      .select()
      .from(projectState)
      .where(eq(projectState.projectId, projectId));
    expect(state!.baseVersionId).toBe(restored.id);
    expect(state!.writer).toBeNull();
  });
});

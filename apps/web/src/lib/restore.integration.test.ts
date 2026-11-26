// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acquireProjectLease,
  assets,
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

  it('gives a second concurrent restore by the same user 409', async () => {
    // Stands in for the same user's first, still-running restore.
    const writer = `restore:${userId}:${randomUUID()}`;
    expect(await acquireProjectLease(db, { projectId, writer, ttlMs: 60_000 })).toBe(true);
    const before = await versionCount();
    await expect(restoreVersion(db, { projectId, number: 2, userId })).rejects.toMatchObject({
      status: 409,
      code: 'project_busy',
    });
    expect(await versionCount()).toBe(before);
    await releaseProjectLease(db, { projectId, writer });
  });

  describe('assets (D20)', () => {
    const sha = (c: string) => c.repeat(64);
    async function assetProject() {
      const [p] = await db
        .insert(projects)
        .values({
          slug: `a-${randomUUID().slice(0, 8)}`,
          name: 'A',
          ownerId: userId,
          kitVersion: '0.0.0',
        })
        .returning();
      const pid = p!.id;
      await db.insert(projectState).values({ projectId: pid });
      for (const c of ['a', 'b']) {
        await db.insert(assets).values({
          projectId: pid,
          hash: sha('f'),
          size: 1,
          mime: 'image/png',
          filename: `${c}.png`,
          path: `raw/${pid}/${c}.png`,
          status: 'ready',
          processedHash: sha(c),
          processedMime: 'image/png',
        });
      }
      const base = { projectId: pid, authorId: userId, summary: 's', source: 'ai_run' } as const;
      return { pid, base };
    }
    const manifestOf = async (id: string) =>
      (await db.select().from(versions).where(eq(versions.id, id)))[0]!.manifest;

    it('restores exactly the target manifest: re-adds its assets, drops newer ones', async () => {
      const { pid, base } = await assetProject();
      const v1 = await createVersion(db, {
        ...base,
        files: new Map([['x.ts', 'x']]),
        assets: [sha('a')],
      });
      await createVersion(db, {
        ...base,
        files: new Map([['y.ts', 'y']]),
        removed: [`public/assets/${sha('a')}.png`],
        assets: [sha('b')],
      });

      const v3 = await restoreVersion(db, { projectId: pid, number: 1, userId });
      expect(await manifestOf(v3.id)).toEqual(await manifestOf(v1.id));
    });

    it('returns 409 restore_assets_missing when a target asset is no longer ready', async () => {
      const { pid, base } = await assetProject();
      await createVersion(db, { ...base, files: new Map([['x.ts', 'x']]), assets: [sha('a')] });
      await createVersion(db, {
        ...base,
        files: new Map(),
        removed: [`public/assets/${sha('a')}.png`],
      });
      await db
        .update(assets)
        .set({ status: 'failed' })
        .where(eq(assets.processedHash, sha('a')));

      await expect(restoreVersion(db, { projectId: pid, number: 1, userId })).rejects.toMatchObject(
        { status: 409, code: 'restore_assets_missing' },
      );
      expect(await db.select().from(versions).where(eq(versions.projectId, pid))).toHaveLength(2);
    });

    it('returns 409 restore_assets_missing for a pre-D20 manifest entry', async () => {
      const { pid, base } = await assetProject();
      const v1 = await createVersion(db, { ...base, files: new Map([['x.ts', 'x']]) });
      await db
        .update(versions)
        .set({ manifest: { ...(await manifestOf(v1.id)), 'public/assets/abc.png': 'abc' } })
        .where(eq(versions.id, v1.id));
      await createVersion(db, { ...base, files: new Map(), removed: ['public/assets/abc.png'] });

      await expect(restoreVersion(db, { projectId: pid, number: 1, userId })).rejects.toMatchObject(
        { status: 409, code: 'restore_assets_missing' },
      );
      expect(await db.select().from(versions).where(eq(versions.projectId, pid))).toHaveLength(2);
    });
  });
});

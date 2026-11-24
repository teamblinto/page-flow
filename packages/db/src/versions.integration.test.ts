// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createVersion,
  projectState,
  projects,
  readVersionFiles,
  user,
  versions,
} from './index.js';

const url = process.env.TEST_DATABASE_URL;
const PARENT_UNIQUE = { cause: { constraint: 'versions_project_id_parent_id_uq' } };

describe.skipIf(!url)('version helpers', () => {
  const { db, pool } = createDb(url ?? '');
  const userId = randomUUID();

  async function newProject() {
    const [p] = await db
      .insert(projects)
      .values({
        slug: `v-${randomUUID().slice(0, 8)}`,
        name: 'Versions',
        ownerId: userId,
        kitVersion: '0.0.0',
      })
      .returning();
    await db.insert(projectState).values({ projectId: p!.id, dirty: true });
    return p!.id;
  }

  const base = { source: 'ai_run' as const, summary: 's', authorId: null };

  beforeAll(async () => {
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('creates version 1 without a parent and points project_state at it', async () => {
    const projectId = await newProject();
    const v1 = await createVersion(db, {
      ...base,
      projectId,
      files: new Map([['src/a.ts', 'a1']]),
      authorId: userId,
    });
    expect(v1.number).toBe(1);
    const [row] = await db.select().from(versions).where(eq(versions.id, v1.id));
    expect(row!.parentId).toBeNull();
    const [state] = await db
      .select()
      .from(projectState)
      .where(eq(projectState.projectId, projectId));
    expect(state).toMatchObject({ baseVersionId: v1.id, dirty: false });
  });

  it('carries unchanged files forward, drops removed ones and keeps history linear', async () => {
    const projectId = await newProject();
    const v1 = await createVersion(db, {
      ...base,
      projectId,
      files: new Map([
        ['src/a.ts', 'a1'],
        ['src/b.ts', 'b1'],
      ]),
    });
    const v2 = await createVersion(db, {
      ...base,
      projectId,
      files: new Map([['src/b.ts', 'b2']]),
    });
    expect(v2.number).toBe(2);
    expect((await readVersionFiles(db, { projectId, versionId: v2.id })).files).toEqual(
      new Map([
        ['src/a.ts', 'a1'],
        ['src/b.ts', 'b2'],
      ]),
    );

    const v3 = await createVersion(db, {
      ...base,
      projectId,
      files: new Map(),
      removed: ['src/a.ts'],
    });
    const read = await readVersionFiles(db, { projectId, versionId: v3.id });
    expect(read).toEqual({ number: 3, files: new Map([['src/b.ts', 'b2']]), assets: [] });

    await expect(
      db
        .insert(versions)
        .values({ projectId, number: 99, parentId: v1.id, source: 'manual', manifest: {} }),
    ).rejects.toMatchObject(PARENT_UNIQUE);
  });

  it('lists asset paths separately from source files', async () => {
    const projectId = await newProject();
    const v1 = await createVersion(db, {
      ...base,
      projectId,
      files: new Map([['index.html', 'x']]),
    });
    const [row] = await db.select().from(versions).where(eq(versions.id, v1.id));
    await db
      .update(versions)
      .set({ manifest: { ...row!.manifest, 'public/assets/abc.png': 'abc' } })
      .where(eq(versions.id, v1.id));
    expect(await readVersionFiles(db, { projectId, versionId: v1.id })).toEqual({
      number: 1,
      files: new Map([['index.html', 'x']]),
      assets: ['public/assets/abc.png'],
    });
  });

  it('rejects text files under public/assets/', async () => {
    const projectId = await newProject();
    await expect(
      createVersion(db, {
        ...base,
        projectId,
        files: new Map([['public/assets/x.svg', '<svg/>']]),
      }),
    ).rejects.toThrow(/public\/assets\//);
    expect(await db.select().from(versions).where(eq(versions.projectId, projectId))).toEqual([]);
  });

  it('throws on a project mismatch', async () => {
    const projectId = await newProject();
    const otherId = await newProject();
    const v1 = await createVersion(db, { ...base, projectId, files: new Map([['a', '1']]) });
    await expect(readVersionFiles(db, { projectId: otherId, versionId: v1.id })).rejects.toThrow();
    await expect(
      createVersion(db, { ...base, projectId: randomUUID(), files: new Map() }),
    ).rejects.toThrow();
  });
});

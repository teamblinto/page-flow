// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assets,
  createDb,
  createVersion,
  projectState,
  projects,
  readDevSlot,
  readVersionFiles,
  requestDevSlot,
  setDevSlot,
  user,
  VersionAssetError,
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

  async function newAsset(
    projectId: string,
    over: Partial<typeof assets.$inferInsert> = {},
  ): Promise<string> {
    const processedHash = over.processedHash ?? randomUUID().replace(/-/g, '').padEnd(64, '0');
    await db.insert(assets).values({
      projectId,
      hash: 'f'.repeat(64),
      size: 3,
      mime: 'image/png',
      filename: 'logo.png',
      path: `raw/${projectId}/x.png`,
      status: 'ready',
      processedMime: 'image/png',
      ...over,
      processedHash,
    });
    return processedHash;
  }

  describe('assets (D20)', () => {
    it('adds public/assets/<processed_hash>.<ext> with the sha256 as its value', async () => {
      const projectId = await newProject();
      const png = await newAsset(projectId);
      const jpg = await newAsset(projectId, { processedMime: 'image/jpeg' });
      const v1 = await createVersion(db, {
        ...base,
        projectId,
        files: new Map([['src/App.tsx', 'x']]),
        assets: [png, jpg],
      });
      const [row] = await db.select().from(versions).where(eq(versions.id, v1.id));
      expect(row!.manifest).toMatchObject({
        [`public/assets/${png}.png`]: png,
        [`public/assets/${jpg}.jpg`]: jpg,
      });
      const read = await readVersionFiles(db, { projectId, versionId: v1.id });
      expect(read.files).toEqual(new Map([['src/App.tsx', 'x']]));
      expect(read.assets.sort()).toEqual(
        [`public/assets/${png}.png`, `public/assets/${jpg}.jpg`].sort(),
      );
    });

    it('carries an asset entry forward to the next version', async () => {
      const projectId = await newProject();
      const png = await newAsset(projectId);
      await createVersion(db, { ...base, projectId, files: new Map([['a', '1']]), assets: [png] });
      const v2 = await createVersion(db, { ...base, projectId, files: new Map([['a', '2']]) });
      const [row] = await db.select().from(versions).where(eq(versions.id, v2.id));
      expect(row!.manifest).toEqual({ a: expect.any(String), [`public/assets/${png}.png`]: png });

      const v3 = await createVersion(db, {
        ...base,
        projectId,
        files: new Map(),
        removed: [`public/assets/${png}.png`],
      });
      expect((await readVersionFiles(db, { projectId, versionId: v3.id })).assets).toEqual([]);
    });

    it.each([
      ['another project', async (_projectId: string) => newAsset(await newProject())],
      ['a pending asset', (projectId: string) => newAsset(projectId, { status: 'pending' })],
      ['a failed asset', (projectId: string) => newAsset(projectId, { status: 'failed' })],
      [
        'a document with no processed hash',
        async (projectId: string) => {
          await db.insert(assets).values({
            projectId,
            hash: 'e'.repeat(64),
            size: 3,
            mime: 'application/pdf',
            filename: 'brief.pdf',
            path: `raw/${projectId}/e.pdf`,
            status: 'ready',
          });
          return 'e'.repeat(64);
        },
      ],
      ['an unknown hash', async () => 'a'.repeat(64)],
      ['a malformed hash', async () => '../../etc/passwd'],
    ])('refuses %s and writes nothing', async (_label, make) => {
      const projectId = await newProject();
      const hash = await make(projectId);
      await expect(
        createVersion(db, { ...base, projectId, files: new Map([['a', '1']]), assets: [hash] }),
      ).rejects.toBeInstanceOf(VersionAssetError);
      expect(await db.select().from(versions).where(eq(versions.projectId, projectId))).toEqual([]);
    });

    it('refuses a ready asset whose processed type has no image extension', async () => {
      const projectId = await newProject();
      const hash = await newAsset(projectId, { processedMime: 'image/svg+xml' });
      await expect(
        createVersion(db, { ...base, projectId, files: new Map(), assets: [hash] }),
      ).rejects.toThrow(/not a ready image asset of this project/);
    });
  });

  describe('assets from sources (D24)', () => {
    const img = (h: string, ext = 'png') => `<img src="/assets/${h}.${ext}" />`;
    const manifestOf = async (id: string) =>
      (await db.select().from(versions).where(eq(versions.id, id)))[0]!.manifest;

    it('adds exactly the ready images the sources reference, across inherited files', async () => {
      const projectId = await newProject();
      const logo = await newAsset(projectId);
      const hero = await newAsset(projectId, { processedMime: 'image/jpeg' });
      const unused = await newAsset(projectId);
      await createVersion(db, {
        ...base,
        projectId,
        files: new Map([['src/Logo.tsx', img(logo)]]),
        assetsFromSources: true,
      });
      const v2 = await createVersion(db, {
        ...base,
        projectId,
        files: new Map([['src/App.tsx', `${img(hero, 'jpg')} ${img(hero, 'jpg')}`]]),
        assetsFromSources: true,
      });
      const m = await manifestOf(v2.id);
      expect(m).toMatchObject({
        [`public/assets/${logo}.png`]: logo,
        [`public/assets/${hero}.jpg`]: hero,
      });
      expect(Object.keys(m).some((p) => p.includes(unused))).toBe(false);
    });

    it('drops an image no source references any more', async () => {
      const projectId = await newProject();
      const logo = await newAsset(projectId);
      await createVersion(db, {
        ...base,
        projectId,
        files: new Map([['src/App.tsx', img(logo)]]),
        assetsFromSources: true,
      });
      const v2 = await createVersion(db, {
        ...base,
        projectId,
        files: new Map([['src/App.tsx', '<p>no image</p>']]),
        assetsFromSources: true,
      });
      expect(Object.keys(await manifestOf(v2.id))).toEqual(['src/App.tsx']);
    });

    it.each([
      ['an unknown hash', async () => 'a'.repeat(64), 'png'],
      ['a foreign hash', async () => newAsset(await newProject()), 'png'],
      ['a wrong extension', (projectId: string) => newAsset(projectId), 'jpg'],
    ])('refuses %s and writes nothing', async (_label, make, ext) => {
      const projectId = await newProject();
      const hash = await make(projectId);
      await expect(
        createVersion(db, {
          ...base,
          projectId,
          files: new Map([['src/App.tsx', img(hash, ext)]]),
          assetsFromSources: true,
        }),
      ).rejects.toBeInstanceOf(VersionAssetError);
      expect(await db.select().from(versions).where(eq(versions.projectId, projectId))).toEqual([]);
    });

    it('refuses assets and assetsFromSources together', async () => {
      const projectId = await newProject();
      await expect(
        createVersion(db, {
          ...base,
          projectId,
          files: new Map(),
          assets: [],
          assetsFromSources: true,
        }),
      ).rejects.toThrow(/not both/);
    });
  });

  it('dev slot: request marks pending, the worker answer replaces it (D26)', async () => {
    const projectId = await newProject();
    expect(await readDevSlot(db, projectId)).toEqual({ status: null, at: null });
    const at = await requestDevSlot(db, projectId);
    expect((await readDevSlot(db, projectId)).status).toBe('pending');
    await setDevSlot(db, projectId, 'built');
    const after = await readDevSlot(db, projectId);
    expect(after.status).toBe('built');
    expect(after.at!.getTime()).toBeGreaterThanOrEqual(at.getTime());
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

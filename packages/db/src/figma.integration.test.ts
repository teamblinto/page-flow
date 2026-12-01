// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  decryptProviderKey,
  encryptProviderKey,
  FIGMA_TOKEN_PROVIDER,
  figmaAssetPath,
  PAGE_SPEC_SCHEMA_VERSION,
  PROVIDER_KEY_VERSION,
  type FigmaCustomSections,
  type FigmaMapping,
  type PageSpec,
} from '@page-flow/shared';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assets,
  auditLog,
  clearFigmaImportCustomRun,
  createDb,
  figmaCache,
  figmaImports,
  getFigmaCache,
  getProviderKeyInfo,
  insertFigmaAsset,
  insertFigmaImport,
  insertPageSpec,
  projects,
  pruneFigmaCache,
  putFigmaCache,
  readEncryptedProviderKey,
  readFigmaImportBySpec,
  readLatestFigmaImport,
  runs,
  setFigmaImportCustomRun,
  setProviderKey,
  user,
  type FigmaCacheKey,
} from './index.js';

const url = process.env.TEST_DATABASE_URL;
const FILE_KEY = 'AbCdEf0123456789XyZ';
const spec: PageSpec = {
  schemaVersion: PAGE_SPEC_SCHEMA_VERSION,
  sections: [{ component: 'Hero', props: { headline: 'Anvils' } }],
  theme: {},
};
const mapping: FigmaMapping = {
  sections: [
    { index: 0, nodeId: '1:3', name: 'Hero', target: { kind: 'kit', component: 'Hero' } },
    { index: 1, nodeId: '1:4', name: 'Odd', target: { kind: 'custom' } },
  ],
};
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const customSections: FigmaCustomSections = [
  {
    index: 1,
    insertAfter: { position: 0, component: 'Hero' },
    width: 1440,
    height: 600,
    texts: ['Odd bit'],
    images: [`/assets/${sha('odd')}.webp`],
  },
];

describe.skipIf(!url)('figma import db contract', () => {
  const { db, pool } = createDb(url ?? '');
  const userId = randomUUID();
  const tag = userId.slice(0, 8);
  let projectA = '';
  let projectB = '';

  const newProject = async (s: string) => {
    const [p] = await db
      .insert(projects)
      .values({ slug: `${s}-${tag}`, name: s, ownerId: userId, kitVersion: '0.0.0' })
      .returning();
    return p!.id;
  };
  const newRun = async (projectId: string, status: 'queued' | 'succeeded' = 'succeeded') => {
    const [r] = await db
      .insert(runs)
      .values({ projectId, kind: 'figma_import', status, createdBy: userId })
      .returning();
    return r!.id;
  };
  const base = (projectId: string, pageSpecId: string) => ({
    projectId,
    runId: null,
    pageSpecId,
    fileKey: FILE_KEY,
    nodeId: '1:2',
    version: '100',
    mapping,
    customSections,
    renderAssetId: null,
    createdBy: userId,
  });

  beforeAll(async () => {
    await db.insert(user).values({ id: userId, name: 'U', email: `${userId}@example.com` });
    projectA = await newProject('fa');
    projectB = await newProject('fb');
  });

  afterAll(async () => {
    await db.delete(projects).where(eq(projects.ownerId, userId));
    await db.delete(user).where(eq(user.id, userId));
    await db.delete(auditLog).where(eq(auditLog.actorId, userId));
    await pool.end();
  });

  it('the migration added the run kind, asset source and tables', async () => {
    const kinds = await db.execute(sql`select unnest(enum_range(null::run_kind))::text as k`);
    expect(kinds.rows.map((r) => r.k)).toContain('figma_import');
    const sources = await db.execute(sql`select unnest(enum_range(null::asset_source))::text as k`);
    expect(sources.rows.map((r) => r.k)).toEqual(['upload', 'figma']);
    const [a] = await db
      .insert(assets)
      .values({
        projectId: projectA,
        hash: sha('upload'),
        size: 1,
        mime: 'image/png',
        filename: 'u.png',
        path: `raw/${projectA}/x.png`,
      })
      .returning();
    expect(a!.source).toBe('upload');
    await expect(
      db.execute(
        sql`insert into figma_cache (project_id, file_key, version, node_id, kind, body)
            values (${projectA}, 'k', 'v', '', 'other', '{}'::jsonb)`,
      ),
    ).rejects.toThrow();
  });

  it('cache rows of one project are invisible to another and a version change is a miss', async () => {
    const key: FigmaCacheKey = {
      projectId: projectA,
      fileKey: FILE_KEY,
      version: '100',
      nodeId: '1:2',
      kind: 'nodes',
    };
    expect(await getFigmaCache(db, key)).toBeNull();
    await putFigmaCache(db, key, { name: 'A' });
    await putFigmaCache(db, key, { name: 'A again' }); // do nothing on conflict
    expect(await getFigmaCache(db, key)).toEqual({ name: 'A' });
    expect(await getFigmaCache(db, { ...key, projectId: projectB })).toBeNull();
    expect(await getFigmaCache(db, { ...key, version: '101' })).toBeNull();
    expect(await getFigmaCache(db, { ...key, kind: 'renders' })).toBeNull();
    await putFigmaCache(db, { ...key, nodeId: '', kind: 'styles' }, { meta: { styles: [] } });
    expect(await getFigmaCache(db, { ...key, nodeId: '', kind: 'styles' })).toEqual({
      meta: { styles: [] },
    });
  });

  it('prunes old cache rows and returns the count', async () => {
    const key: FigmaCacheKey = {
      projectId: projectB,
      fileKey: FILE_KEY,
      version: '1',
      nodeId: '',
      kind: 'image_fills',
    };
    await putFigmaCache(db, key, {});
    await db
      .update(figmaCache)
      .set({ createdAt: new Date(Date.now() - 31 * 86_400_000) })
      .where(eq(figmaCache.projectId, projectB));
    const n = await pruneFigmaCache(db, new Date(Date.now() - 30 * 86_400_000));
    expect(n).toBeGreaterThanOrEqual(1);
    expect(await getFigmaCache(db, key)).toBeNull();
    expect(
      await getFigmaCache(db, {
        projectId: projectA,
        fileKey: FILE_KEY,
        version: '100',
        nodeId: '1:2',
        kind: 'nodes',
      }),
    ).not.toBeNull();
  });

  it('inserts and reads an import; refuses another project’s spec, run or asset', async () => {
    const own = await insertPageSpec(db, { projectId: projectA, briefId: null, spec });
    const foreign = await insertPageSpec(db, { projectId: projectB, briefId: null, spec });
    const foreignRun = await newRun(projectB);
    await expect(insertFigmaImport(db, base(projectA, foreign.id))).rejects.toThrow(
      /not in project/,
    );
    await expect(
      insertFigmaImport(db, { ...base(projectA, own.id), runId: foreignRun }),
    ).rejects.toThrow(/not in project/);
    const foreignAsset = await insertFigmaAsset(db, {
      projectId: projectB,
      hash: sha('b-render'),
      processedHash: sha('b-render-p'),
      processedMime: 'image/png',
      size: 10,
      filename: 'render.png',
      path: figmaAssetPath(FILE_KEY, 'render'),
    });
    await expect(
      insertFigmaImport(db, { ...base(projectA, own.id), renderAssetId: foreignAsset.id }),
    ).rejects.toThrow(/not in project/);
    const badMapping = { sections: [] } as unknown as FigmaMapping;
    await expect(
      insertFigmaImport(db, { ...base(projectA, own.id), mapping: badMapping }),
    ).rejects.toThrow();
    // Custom sections must be valid and be exactly the mapping's custom ones.
    for (const bad of [
      [{ ...customSections[0]!, images: ['/etc/passwd'] }],
      [],
      [{ ...customSections[0]!, index: 0 }],
      [...customSections, { ...customSections[0]!, index: 2 }],
    ])
      await expect(
        insertFigmaImport(db, {
          ...base(projectA, own.id),
          customSections: bad as FigmaCustomSections,
        }),
      ).rejects.toThrow();
    expect(
      await db.select().from(figmaImports).where(eq(figmaImports.projectId, projectA)),
    ).toHaveLength(0);

    const runId = await newRun(projectA);
    const render = await insertFigmaAsset(db, {
      projectId: projectA,
      hash: sha('a-render'),
      processedHash: sha('a-render-p'),
      processedMime: 'image/png',
      size: 10,
      filename: 'render.png',
      path: figmaAssetPath(FILE_KEY, 'render'),
      createdBy: userId,
    });
    const { id } = await insertFigmaImport(db, {
      ...base(projectA, own.id),
      runId,
      renderAssetId: render.id,
    });
    const latest = await readLatestFigmaImport(db, projectA);
    expect(latest).toMatchObject({
      id,
      runId,
      pageSpecId: own.id,
      mapping,
      customSections,
      customRunId: null,
    });
    expect(await readFigmaImportBySpec(db, projectA, own.id)).toEqual(latest);
    expect(await readFigmaImportBySpec(db, projectB, own.id)).toBeNull();
    expect(await readLatestFigmaImport(db, projectB)).toBeNull();
    // One import per spec.
    await expect(insertFigmaImport(db, base(projectA, own.id))).rejects.toThrow();

    const editRun = await newRun(projectA, 'queued');
    await expect(setFigmaImportCustomRun(db, projectA, id, foreignRun)).rejects.toThrow(
      /not in project/,
    );
    expect(await setFigmaImportCustomRun(db, projectB, id, foreignRun)).toBe(false);
    expect(await setFigmaImportCustomRun(db, projectA, id, editRun)).toBe(true);
    expect((await readLatestFigmaImport(db, projectA))?.customRunId).toBe(editRun);
    // onlyIfUnset never replaces a recorded follow-up; clearing only forgets that same run.
    const otherRun = await newRun(projectA);
    expect(await setFigmaImportCustomRun(db, projectA, id, otherRun, { onlyIfUnset: true })).toBe(
      false,
    );
    expect(await clearFigmaImportCustomRun(db, projectA, id, otherRun)).toBe(false);
    expect(await clearFigmaImportCustomRun(db, projectB, id, editRun)).toBe(false);
    expect((await readLatestFigmaImport(db, projectA))?.customRunId).toBe(editRun);
    expect(await clearFigmaImportCustomRun(db, projectA, id, editRun)).toBe(true);
    expect(await setFigmaImportCustomRun(db, projectA, id, otherRun, { onlyIfUnset: true })).toBe(
      true,
    );
    expect((await readLatestFigmaImport(db, projectA))?.customRunId).toBe(otherRun);
  });

  it('dedupes figma assets per project and refuses bad input', async () => {
    const input = {
      projectId: projectA,
      hash: sha('fill-1'),
      processedHash: sha('fill-1-p'),
      processedMime: 'image/webp',
      size: 1234,
      filename: 'abc123.webp',
      path: figmaAssetPath(FILE_KEY, 'abc123'),
    };
    const first = await insertFigmaAsset(db, input);
    expect(first).toMatchObject({
      source: 'figma',
      status: 'ready',
      processedHash: input.processedHash,
    });
    const again = await insertFigmaAsset(db, { ...input, path: figmaAssetPath(FILE_KEY, 'other') });
    expect(again.id).toBe(first.id);
    expect(again.path).toBe(input.path);
    const inB = await insertFigmaAsset(db, { ...input, projectId: projectB });
    expect(inB.id).not.toBe(first.id);
    // An upload with the same raw hash is a separate row.
    await db.insert(assets).values({
      projectId: projectA,
      hash: input.hash,
      size: 1,
      mime: 'image/png',
      filename: 'u.png',
      path: `raw/${projectA}/u.png`,
    });
    expect((await insertFigmaAsset(db, input)).id).toBe(first.id);

    await expect(insertFigmaAsset(db, { ...input, hash: 'x' })).rejects.toThrow();
    await expect(insertFigmaAsset(db, { ...input, processedMime: 'text/html' })).rejects.toThrow();
    await expect(
      insertFigmaAsset(db, { ...input, path: `raw/${projectA}/x.png` }),
    ).rejects.toThrow();
  });

  it('the figma token round-trips through the provider-key helpers', async () => {
    const secret = randomBytes(32);
    const token = 'figd_' + 'Ab3-_x'.repeat(7);
    await setProviderKey(db, {
      userId,
      provider: FIGMA_TOKEN_PROVIDER,
      encrypted: encryptProviderKey({ plaintext: token, userId, provider: 'figma', secret }),
      last4: token.slice(-4),
    });
    expect(await getProviderKeyInfo(db, userId, 'figma')).toMatchObject({
      provider: 'figma',
      last4: token.slice(-4),
    });
    const row = await readEncryptedProviderKey(db, userId, FIGMA_TOKEN_PROVIDER);
    expect(JSON.stringify(row)).not.toContain(token);
    expect(decryptProviderKey(row!, { [PROVIDER_KEY_VERSION]: secret })).toBe(token);
  });

  it('import, cache and figma assets cascade with the project', async () => {
    const projectC = await newProject('fc');
    const s = await insertPageSpec(db, { projectId: projectC, briefId: null, spec });
    await insertFigmaImport(db, base(projectC, s.id));
    await putFigmaCache(
      db,
      { projectId: projectC, fileKey: FILE_KEY, version: '1', nodeId: '1:2', kind: 'nodes' },
      {},
    );
    const a = await insertFigmaAsset(db, {
      projectId: projectC,
      hash: sha('c'),
      processedHash: sha('c-p'),
      processedMime: 'image/png',
      size: 1,
      filename: 'c.png',
      path: figmaAssetPath(FILE_KEY, 'render'),
    });
    await db.delete(projects).where(eq(projects.id, projectC));
    expect(
      await db.select().from(figmaImports).where(eq(figmaImports.projectId, projectC)),
    ).toHaveLength(0);
    expect(
      await db.select().from(figmaCache).where(eq(figmaCache.projectId, projectC)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(assets)
        .where(inArray(assets.id, [a.id])),
    ).toHaveLength(0);
  });
});

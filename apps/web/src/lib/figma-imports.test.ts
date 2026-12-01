import { randomUUID } from 'node:crypto';
import { createDb, insertFigmaImport, insertPageSpec, runs, user } from '@page-flow/db';
import {
  type FigmaCustomSections,
  type FigmaMapping,
  PAGE_SPEC_SCHEMA_VERSION,
  type PageSpec,
} from '@page-flow/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getLatestFigmaImport } from './figma-imports';
import { createProject } from './projects';

const session = vi.hoisted(() => ({ userId: '' }));
const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('./auth', () => ({
  getSession: async () => (session.userId ? { user: { id: session.userId } } : null),
}));
vi.mock('./db', () => ({ getDb: () => holder.db }));

const mapping: FigmaMapping = {
  sections: [
    { index: 0, nodeId: '1:3', name: 'Hero', target: { kind: 'kit', component: 'Hero' } },
    { index: 1, nodeId: '1:4', name: 'Odd', target: { kind: 'custom' } },
  ],
};
const customSections: FigmaCustomSections = [
  {
    index: 1,
    insertAfter: { position: 0, component: 'Hero' },
    width: 1440,
    height: 600,
    texts: ['Odd'],
    images: [],
  },
];

// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('GET /api/projects/:id/figma-imports/latest', () => {
  const { db, pool } = createDb(url ?? '');
  holder.db = db;
  const owner = randomUUID();
  const stranger = randomUUID();
  let projectId = '';
  let emptyProjectId = '';

  const get = (pid: string) =>
    getLatestFigmaImport(
      new Request(`http://localhost:3000/api/projects/${pid}/figma-imports/latest`),
      { params: Promise.resolve({ id: pid }) },
    );

  beforeAll(async () => {
    for (const [k, v] of Object.entries({
      DATABASE_URL: 'postgres://localhost/test',
      APP_URL: 'http://localhost:3000',
      ROOT_DOMAIN: 'localhost',
      BETTER_AUTH_SECRET: 'x'.repeat(32),
      GOOGLE_CLIENT_ID: 'id',
      GOOGLE_CLIENT_SECRET: 'secret',
      GOOGLE_WORKSPACE_DOMAIN: 'example.com',
      PREVIEW_TOKEN_SECRET: 'y'.repeat(32),
      GITHUB_WEBHOOK_SECRET: 'hook',
      WORKSPACES_DIR: '/tmp/ws',
      ASSETS_DIR: '/tmp/assets',
      LP_KIT_VERSION: '1.4.0',
      PROVIDER_KEY_SECRET: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    }))
      vi.stubEnv(k, v);
    await db.insert(user).values([
      { id: owner, name: 'Owner', email: `${owner}@example.com` },
      { id: stranger, name: 'Stranger', email: `${stranger}@example.com` },
    ]);
    projectId = (
      await createProject(db, { name: 'F', slug: `f-${owner.slice(0, 8)}`, ownerId: owner })
    ).id;
    emptyProjectId = (
      await createProject(db, { name: 'E', slug: `e-${owner.slice(0, 8)}`, ownerId: owner })
    ).id;
    session.userId = owner;
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool.end();
  });

  it('answers { import: null } when the project has none', async () => {
    const res = await get(emptyProjectId);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ import: null });
  });

  it('answers the newest import with exactly the documented fields', async () => {
    const spec: PageSpec = {
      schemaVersion: PAGE_SPEC_SCHEMA_VERSION,
      sections: [{ component: 'Hero', props: { headline: 'H' } }],
      theme: {},
    };
    const [run] = await db
      .insert(runs)
      .values({ projectId, kind: 'figma_import', status: 'succeeded', createdBy: owner })
      .returning();
    const older = await insertPageSpec(db, { projectId, briefId: null, spec });
    await insertFigmaImport(db, {
      projectId,
      runId: run!.id,
      pageSpecId: older.id,
      fileKey: 'AbCdEfGhIj1234',
      nodeId: '1:1',
      version: '1',
      mapping,
      customSections,
      renderAssetId: null,
      createdBy: owner,
    });
    const newer = await insertPageSpec(db, { projectId, briefId: null, spec });
    const { id } = await insertFigmaImport(db, {
      projectId,
      runId: run!.id,
      pageSpecId: newer.id,
      fileKey: 'AbCdEfGhIj1234',
      nodeId: '1:2',
      version: '2',
      mapping,
      customSections,
      renderAssetId: null,
      createdBy: owner,
    });
    const res = await get(projectId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { import: Record<string, unknown> };
    expect(Object.keys(body.import).sort()).toEqual([
      'createdAt',
      'customRunId',
      'fileKey',
      'id',
      'mapping',
      'nodeId',
      'renderAssetId',
      'specId',
      'version',
    ]);
    expect(body.import).toMatchObject({
      id,
      specId: newer.id,
      nodeId: '1:2',
      version: '2',
      mapping,
      renderAssetId: null,
      customRunId: null,
    });
  });

  it('404s for a non-member, 401 without a session', async () => {
    session.userId = stranger;
    expect((await get(projectId)).status).toBe(404);
    session.userId = '';
    expect((await get(projectId)).status).toBe(401);
    session.userId = owner;
  });
});

// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createVersion, shareLinks, user } from '@page-flow/db';
import { createProject } from '../../../../../lib/projects';
import { POST } from './route';

const userId = randomUUID();
const holder = vi.hoisted(() => ({ db: undefined as unknown }));
// The root vitest config has no `@/` alias; map the route's imports to the real modules.
vi.mock('@/lib/api', () => import('../../../../../lib/api'));
vi.mock('@/lib/env', () => import('../../../../../lib/env'));
vi.mock('@/lib/db', () => ({ getDb: () => holder.db }));
vi.mock('../../../../../lib/db', () => ({ getDb: () => holder.db }));
vi.mock('../../../../../lib/auth', () => ({
  getSession: async () => ({ user: { id: userId } }),
}));

const testEnv = {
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
};

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('POST /api/projects/:id/share-links', () => {
  const { db, pool } = createDb(url ?? '');
  holder.db = db;
  let projectId = '';
  const post = () =>
    POST(
      new Request(`http://localhost:3000/api/projects/${projectId}/share-links`, {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: projectId }) },
    );
  const versionOf = async (res: Response) => {
    const { id } = (await res.json()) as { id: string };
    const [row] = await db.select().from(shareLinks).where(eq(shareLinks.id, id));
    return row!.versionId;
  };
  const version = (content: string) =>
    createVersion(db, {
      projectId,
      files: new Map([['a.ts', content]]),
      source: 'ai_run',
      summary: 's',
      authorId: null,
    });

  beforeAll(async () => {
    for (const [k, v] of Object.entries(testEnv)) vi.stubEnv(k, v);
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
    const p = await createProject(db, {
      name: 'S',
      slug: `s-${userId.slice(0, 8)}`,
      ownerId: userId,
    });
    projectId = p.id;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool.end();
  });

  it('pins the project current version, or none before the first version', async () => {
    const empty = await post();
    expect(empty.status).toBe(201);
    expect(await versionOf(empty)).toBeNull();

    await version('1');
    const v2 = await version('2');
    const res = await post();
    expect(res.status).toBe(201);
    expect(await versionOf(res)).toBe(v2.id);
  });
});

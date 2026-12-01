import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, projects, user } from '@page-flow/db';
import { envSchema } from './env';
import { createProject, createProjectBody } from './projects';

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

describe('LP_KIT_VERSION env', () => {
  it('accepts an exact version', () => {
    expect(envSchema.parse(testEnv).LP_KIT_VERSION).toBe('1.4.0');
  });

  it.each([undefined, '', 'latest', '^1.4.0', 'v1.4.0', '1.4'])('rejects %s', (v) => {
    expect(envSchema.safeParse({ ...testEnv, LP_KIT_VERSION: v }).success).toBe(false);
  });
});

describe('createProjectBody', () => {
  it('drops a client-supplied kit version', () => {
    const body = createProjectBody.parse({ name: 'A', slug: 'a-1', kitVersion: 'latest' });
    expect(body).toEqual({ name: 'A', slug: 'a-1' });
  });
});

// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('createProject', () => {
  const { db, pool } = createDb(url ?? '');
  const userId = randomUUID();

  beforeAll(async () => {
    for (const [k, v] of Object.entries(testEnv)) vi.stubEnv(k, v);
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool.end();
  });

  it('stores the configured LP_KIT_VERSION, even when the body asks for another', async () => {
    const body = createProjectBody.parse({
      name: 'K',
      slug: `k-${userId.slice(0, 8)}`,
      kitVersion: 'latest',
    });
    const { id } = await createProject(db, { ...body, ownerId: userId });
    const [row] = await db.select().from(projects).where(eq(projects.id, id));
    expect(row!.kitVersion).toBe('1.4.0');
  });
});

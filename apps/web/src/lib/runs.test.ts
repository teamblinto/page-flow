import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { assets, createDb, runs, user } from '@page-flow/db';
import { route } from './api';
import { createProject } from './projects';
import { runBody, startRun } from './runs';

const userId = randomUUID();
const holder = vi.hoisted(() => ({ db: undefined as unknown, enqueue: vi.fn() }));
vi.mock('./auth', () => ({ getSession: async () => ({ user: { id: userId } }) }));
vi.mock('./db', () => ({ getDb: () => holder.db }));
vi.mock('./queue', () => ({ enqueue: holder.enqueue }));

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
};

describe('runBody', () => {
  it.each([
    [{ kind: 'intake', text: 'hi' }],
    [{ kind: 'intake', assetIds: [randomUUID()] }],
    [{ kind: 'edit', message: 'make it blue' }],
  ])('accepts %j', (body) => {
    expect(runBody.safeParse(body).success).toBe(true);
  });

  it.each([
    [{ kind: 'intake', text: 'hi', extra: 1 }],
    [{ kind: 'intake', assetIds: ['not-a-uuid'] }],
    [{ kind: 'intake', text: 'x'.repeat(50_001) }],
    [{ kind: 'nope' }],
  ])('rejects %j', (body) => {
    expect(runBody.safeParse(body).success).toBe(false);
  });
});

// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('POST /api/projects/:id/runs', () => {
  const { db, pool } = createDb(url ?? '');
  holder.db = db;
  const post = route({ minRole: 'member', body: runBody }, startRun);
  let projectId = '';
  let otherProjectId = '';

  const send = (body: unknown) =>
    post(
      new Request(`http://localhost:3000/api/projects/${projectId}/runs`, {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id: projectId }) },
    );

  async function asset(pid: string, status: 'pending' | 'ready' | 'failed' = 'ready') {
    const hash = randomUUID().replaceAll('-', '').repeat(2);
    const [a] = await db
      .insert(assets)
      .values({
        projectId: pid,
        hash,
        size: 1,
        mime: 'application/pdf',
        filename: 'b.pdf',
        path: `raw/${pid}/${hash}.pdf`,
        status,
      })
      .returning();
    return a!.id;
  }

  const runCount = async () =>
    (await db.select().from(runs).where(eq(runs.projectId, projectId))).length;

  beforeAll(async () => {
    for (const [k, v] of Object.entries(testEnv)) vi.stubEnv(k, v);
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
    projectId = (
      await createProject(db, { name: 'R', slug: `rn-${userId.slice(0, 8)}`, ownerId: userId })
    ).id;
    otherProjectId = (
      await createProject(db, { name: 'O', slug: `ro-${userId.slice(0, 8)}`, ownerId: userId })
    ).id;
  });
  beforeEach(() => holder.enqueue.mockClear());
  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool.end();
  });

  it('stores trimmed intake input in runs.input and enqueues the run', async () => {
    const assetId = await asset(projectId);
    const res = await send({ kind: 'intake', text: '  Acme  ', assetIds: [assetId] });
    expect(res.status).toBe(201);
    const { runId } = await res.json();
    const [row] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(row).toMatchObject({ kind: 'intake', input: { text: 'Acme', assetIds: [assetId] } });
    expect(holder.enqueue).toHaveBeenCalledWith('run', { runId });
    await db.update(runs).set({ status: 'succeeded' }).where(eq(runs.id, runId));
  });

  it.each([
    ['another project', () => asset(otherProjectId)],
    ['a pending asset', () => asset(projectId, 'pending')],
    ['a failed asset', () => asset(projectId, 'failed')],
    ['an unknown asset', async () => randomUUID()],
  ])('returns 400 invalid_assets for %s', async (_, make) => {
    const before = await runCount();
    const res = await send({ kind: 'intake', assetIds: [await make()] });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_assets');
    expect(await runCount()).toBe(before);
    expect(holder.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ['no text and no assets', { kind: 'intake' }],
    ['blank text', { kind: 'intake', text: '   ' }],
    ['an unknown field', { kind: 'intake', text: 'a', message: 'b' }],
  ])('returns 400 for %s', async (_, body) => {
    const res = await send(body);
    expect(res.status).toBe(400);
    expect(holder.enqueue).not.toHaveBeenCalled();
  });

  it('rejects a foreign Origin', async () => {
    const res = await post(
      new Request(`http://localhost:3000/api/projects/${projectId}/runs`, {
        method: 'POST',
        headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'intake', text: 'a' }),
      }),
      { params: Promise.resolve({ id: projectId }) },
    );
    expect(res.status).toBe(403);
  });
});

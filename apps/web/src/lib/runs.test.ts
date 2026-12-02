import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { asc, desc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  aiModels,
  assets,
  createDb,
  deleteProviderKey,
  messages,
  runEvents,
  runs,
  setProviderKey,
  user,
} from '@page-flow/db';
import { route } from './api';
import { createProject } from './projects';
import { runBody, startRun } from './runs';

const userId = randomUUID();
const holder = vi.hoisted(() => ({ db: undefined as unknown, enqueue: vi.fn() }));
vi.mock('./auth', () => ({ getSession: async () => ({ user: { id: userId } }) }));
vi.mock('./db', () => ({ getDb: () => holder.db }));
vi.mock('./queue', () => ({ enqueue: holder.enqueue }));

const assetsDir = mkdtempSync(path.join(tmpdir(), 'pf-runs-assets-'));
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
  ASSETS_DIR: assetsDir,
  LP_KIT_VERSION: '1.4.0',
  PROVIDER_KEY_SECRET: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
};

const FIGMA_URL = 'https://www.figma.com/design/AbCdEfGhIj1234/Landing?node-id=12-34';

describe('runBody', () => {
  it.each([
    [{ kind: 'intake', text: 'hi' }],
    [{ kind: 'intake', assetIds: [randomUUID()] }],
    [{ kind: 'edit', message: 'make it blue' }],
    [{ kind: 'edit', retryOfRunId: randomUUID(), aiModelId: randomUUID() }],
    [{ kind: 'plan' }],
    [{ kind: 'figma_import', url: FIGMA_URL }],
    [{ kind: 'figma_import', url: FIGMA_URL, tokens: { color: { primary: '#123456' } } }],
  ])('accepts %j', (body) => {
    expect(runBody.safeParse(body).success).toBe(true);
  });

  it.each([
    [{ kind: 'intake', text: 'hi', extra: 1 }],
    [{ kind: 'intake', assetIds: ['not-a-uuid'] }],
    [{ kind: 'intake', text: 'x'.repeat(50_001) }],
    [{ kind: 'nope' }],
    [{ kind: 'edit', retryOfRunId: randomUUID() }],
    [{ kind: 'edit', aiModelId: randomUUID() }],
    [{ kind: 'edit', retryOfRunId: randomUUID(), aiModelId: randomUUID(), message: 'x' }],
    [{ kind: 'edit', retryOfRunId: 'nope', aiModelId: randomUUID() }],
    [{ kind: 'figma_import' }],
    [{ kind: 'figma_import', url: FIGMA_URL, message: 'x' }],
    [{ kind: 'figma_import', url: FIGMA_URL, tokens: { color: 'red' } }],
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
    await rm(assetsDir, { recursive: true, force: true });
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

  it('fails the run when the enqueue throws, so the next run is not blocked', async () => {
    holder.enqueue.mockRejectedValueOnce(new Error('queue down'));
    const res = await send({ kind: 'plan' });
    expect(res.status).toBe(500);
    const [row] = await db
      .select()
      .from(runs)
      .where(eq(runs.projectId, projectId))
      .orderBy(desc(runs.createdAt))
      .limit(1);
    expect(row).toMatchObject({ status: 'failed', error: 'the run could not be queued' });
    const events = await db
      .select()
      .from(runEvents)
      .where(eq(runEvents.runId, row!.id))
      .orderBy(asc(runEvents.seq));
    expect(events.map((e) => e.type)).toEqual(['error', 'status', 'done']);

    const next = await send({ kind: 'plan' });
    expect(next.status).toBe(201);
    await db
      .update(runs)
      .set({ status: 'succeeded' })
      .where(eq(runs.id, (await next.json()).runId));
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

  describe('retry on another model (D23)', () => {
    const model = async (enabled = true) => {
      const [m] = await db
        .insert(aiModels)
        .values({
          provider: 'openai',
          modelId: `m-${randomUUID()}`,
          inputPricePerMtok: '1',
          outputPricePerMtok: '1',
          enabled,
        })
        .returning();
      return m!.id;
    };
    let used = '';
    let other = '';
    beforeAll(async () => {
      used = await model();
      other = await model();
    });

    const sendTo = (pid: string, body: unknown) =>
      post(
        new Request(`http://localhost:3000/api/projects/${pid}/runs`, {
          method: 'POST',
          headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ id: pid }) },
      );

    /** A fresh project whose latest run is a failed edit on `aiModelId` with a user message. */
    async function failedEdit(
      opts: { aiModelId?: string | null; kind?: 'edit' | 'intake'; message?: boolean } = {},
    ) {
      const pid = (
        await createProject(db, {
          name: 'Retry',
          slug: `rt-${randomUUID().slice(0, 8)}`,
          ownerId: userId,
        })
      ).id;
      const [run] = await db
        .insert(runs)
        .values({
          projectId: pid,
          kind: opts.kind ?? 'edit',
          status: 'failed',
          createdBy: userId,
          aiModelId: opts.aiModelId === undefined ? used : opts.aiModelId,
        })
        .returning();
      if (opts.message !== false)
        await db.insert(messages).values({
          projectId: pid,
          runId: run!.id,
          role: 'user',
          content: 'Make it blue',
          selectedElement: { file: 'src/App.tsx' },
          authorId: userId,
        });
      return { pid, failedId: run!.id };
    }

    const retry = (pid: string, retryOfRunId: string, aiModelId = other) =>
      sendTo(pid, { kind: 'edit', retryOfRunId, aiModelId });

    async function expectRefused(res: Response, status: number, code: string, pid: string, n = 1) {
      expect(res.status).toBe(status);
      expect((await res.json()).error).toBe(code);
      expect(await db.select().from(runs).where(eq(runs.projectId, pid))).toHaveLength(n);
      expect(holder.enqueue).not.toHaveBeenCalled();
    }

    it('queues a retry on the chosen model with the failed run message copied', async () => {
      const { pid, failedId } = await failedEdit();
      const res = await retry(pid, failedId);
      expect(res.status).toBe(201);
      const { runId } = await res.json();
      const [row] = await db.select().from(runs).where(eq(runs.id, runId));
      expect(row).toMatchObject({
        kind: 'edit',
        status: 'queued',
        retryOfRunId: failedId,
        aiModelId: other,
        createdBy: userId,
      });
      const copied = await db.select().from(messages).where(eq(messages.runId, runId));
      expect(copied).toMatchObject([
        { role: 'user', content: 'Make it blue', selectedElement: { file: 'src/App.tsx' } },
      ]);
      expect(holder.enqueue).toHaveBeenCalledWith('run', { runId });
    });

    it('returns 404 run_not_found for a run of another project', async () => {
      const { failedId } = await failedEdit();
      const { pid } = await failedEdit();
      await expectRefused(await retry(pid, failedId), 404, 'run_not_found', pid);
    });

    it('returns 409 retry_not_failed for a run that did not fail', async () => {
      const { pid, failedId } = await failedEdit();
      await db.update(runs).set({ status: 'succeeded' }).where(eq(runs.id, failedId));
      await expectRefused(await retry(pid, failedId), 409, 'retry_not_failed', pid);
    });

    it('returns 409 retry_not_edit for a failed run of another kind', async () => {
      const { pid, failedId } = await failedEdit({ kind: 'intake' });
      await expectRefused(await retry(pid, failedId), 409, 'retry_not_edit', pid);
    });

    it('returns 409 retry_not_latest when a newer run exists', async () => {
      const { pid, failedId } = await failedEdit();
      await db
        .insert(runs)
        .values({ projectId: pid, kind: 'edit', status: 'succeeded', createdBy: userId });
      await expectRefused(await retry(pid, failedId), 409, 'retry_not_latest', pid, 2);
    });

    it('returns 409 retry_no_message when the failed run has no user message', async () => {
      const { pid, failedId } = await failedEdit({ message: false });
      await expectRefused(await retry(pid, failedId), 409, 'retry_no_message', pid);
    });

    it.each([
      ['an unknown model', async () => randomUUID(), 'model_unavailable'],
      ['a disabled model', () => model(false), 'model_unavailable'],
      ['the failed run model', async () => used, 'model_same'],
    ])('returns 422 for %s', async (_, pick, code) => {
      const { pid, failedId } = await failedEdit();
      await expectRefused(await retry(pid, failedId, await pick()), 422, code, pid);
    });

    it('compares a legacy run without ai_model_id by its recorded runs.model', async () => {
      const [m] = await db.select().from(aiModels).where(eq(aiModels.id, used));
      const { pid, failedId } = await failedEdit({ aiModelId: null });
      await db
        .update(runs)
        .set({ model: `${m!.provider}/${m!.modelId}` })
        .where(eq(runs.id, failedId));
      await expectRefused(await retry(pid, failedId, used), 422, 'model_same', pid);
      expect((await retry(pid, failedId, other)).status).toBe(201);
    });
  });

  describe('figma_import (D29)', () => {
    const connect = () =>
      setProviderKey(db, {
        userId,
        provider: 'figma',
        encrypted: { ciphertext: 'Y2lwaGVy', iv: 'aXY=', authTag: 'dGFn', keyVersion: 1 },
        last4: 'abcd',
      });

    it('stores the input and enqueues the run like a plan run', async () => {
      await connect();
      const tokens = { color: { primary: '#123456' } };
      const res = await send({ kind: 'figma_import', url: FIGMA_URL, tokens });
      expect(res.status).toBe(201);
      const { runId } = await res.json();
      const [row] = await db.select().from(runs).where(eq(runs.id, runId));
      expect(row).toMatchObject({
        kind: 'figma_import',
        status: 'queued',
        createdBy: userId,
        input: { url: FIGMA_URL, tokens },
      });
      expect(holder.enqueue).toHaveBeenCalledWith('run', { runId });
      // The worker's assets mount is read-only, so the folder its image processing writes into exists already.
      expect((await stat(path.join(assetsDir, 'processed', projectId))).isDirectory()).toBe(true);
      // One active run per project, as for every kind.
      const again = await send({ kind: 'figma_import', url: FIGMA_URL });
      expect(again.status).toBe(409);
      expect((await again.json()).error).toBe('run_active');
      await db.update(runs).set({ status: 'succeeded' }).where(eq(runs.id, runId));
    });

    it.each([
      'https://evil.com/design/AbCdEfGhIj1234/Landing?node-id=12-34',
      'https://figma.com.evil.com/design/AbCdEfGhIj1234/Landing?node-id=12-34',
      'http://www.figma.com/design/AbCdEfGhIj1234/Landing?node-id=12-34',
      'https://www.figma.com/board/AbCdEfGhIj1234/Landing?node-id=12-34',
      'https://www.figma.com/design/AbCdEfGhIj1234/Landing',
      'not a url',
      `${FIGMA_URL}&x=${'a'.repeat(2100)}`,
    ])('refuses %s with 400 invalid_figma_url and queues nothing', async (bad) => {
      await connect();
      const before = await runCount();
      const res = await send({ kind: 'figma_import', url: bad });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_figma_url' });
      expect(await runCount()).toBe(before);
      expect(holder.enqueue).not.toHaveBeenCalled();
    });

    it('refuses a token export over the cap with 400 and queues nothing', async () => {
      await connect();
      const before = await runCount();
      const tokens = { color: Object.fromEntries([['big', 'x'.repeat(70_000)]]) };
      const res = await send({ kind: 'figma_import', url: FIGMA_URL, tokens });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('invalid_request');
      expect(await runCount()).toBe(before);
      expect(holder.enqueue).not.toHaveBeenCalled();
    });

    it('answers 409 figma_not_connected without a saved token and queues nothing', async () => {
      await deleteProviderKey(db, userId, 'figma');
      await rm(path.join(assetsDir, 'processed'), { recursive: true, force: true });
      const before = await runCount();
      const res = await send({ kind: 'figma_import', url: FIGMA_URL });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'figma_not_connected' });
      expect(await runCount()).toBe(before);
      await expect(stat(path.join(assetsDir, 'processed', projectId))).rejects.toThrow();
      expect(holder.enqueue).not.toHaveBeenCalled();
    });

    it('intake refuses a figma asset with 400 invalid_assets', async () => {
      const hash = randomUUID().replaceAll('-', '').repeat(2);
      const [a] = await db
        .insert(assets)
        .values({
          projectId,
          hash,
          size: 1,
          mime: 'image/png',
          filename: 'render.png',
          path: 'figma:AbCdEfGhIj1234/render',
          source: 'figma',
          status: 'ready',
          processedHash: hash,
          processedMime: 'image/png',
        })
        .returning();
      const res = await send({ kind: 'intake', assetIds: [a!.id] });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('invalid_assets');
      expect(holder.enqueue).not.toHaveBeenCalled();
    });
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

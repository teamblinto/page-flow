// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RUN_EVENTS_CHANNEL } from '@page-flow/shared';
import {
  AccessDeniedError,
  acquireProjectLease,
  aiModels,
  appendRunEvent,
  assertProjectAccess,
  createDb,
  createVersion,
  deployments,
  githubRepos,
  projectMembers,
  projects,
  releaseProjectLease,
  runs,
  shareLinks,
  user,
  versions,
} from './index.js';

const url = process.env.TEST_DATABASE_URL;
const PARENT_UNIQUE = { cause: { constraint: 'versions_project_id_parent_id_uq' } };

describe.skipIf(!url)('db integration', () => {
  const { db, pool } = createDb(url ?? '');
  const userId = randomUUID();
  const outsiderId = randomUUID();
  let projectId = '';

  beforeAll(async () => {
    await db.insert(user).values([
      { id: userId, name: 'Owner', email: `${userId}@example.com` },
      { id: outsiderId, name: 'Outsider', email: `${outsiderId}@example.com` },
    ]);
    const [p] = await db
      .insert(projects)
      .values({
        slug: `t-${userId.slice(0, 8)}`,
        name: 'Test',
        ownerId: userId,
        kitVersion: '0.0.0',
      })
      .returning();
    projectId = p!.id;
    await db.insert(projectMembers).values({ projectId, userId, role: 'member' });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('checks project access by role', async () => {
    await expect(assertProjectAccess(db, { projectId, userId, minRole: 'viewer' })).resolves.toBe(
      'member',
    );
    await expect(
      assertProjectAccess(db, { projectId, userId, minRole: 'admin' }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      assertProjectAccess(db, { projectId, userId: outsiderId, minRole: 'viewer' }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it('gives the lease to one writer at a time', async () => {
    expect(await acquireProjectLease(db, { projectId, writer: 'a', ttlMs: 60_000 })).toBe(true);
    expect(await acquireProjectLease(db, { projectId, writer: 'b', ttlMs: 60_000 })).toBe(false);
    expect(await acquireProjectLease(db, { projectId, writer: 'a', ttlMs: 60_000 })).toBe(true);
    await releaseProjectLease(db, { projectId, writer: 'a' });
    expect(await acquireProjectLease(db, { projectId, writer: 'b', ttlMs: 60_000 })).toBe(true);
    await releaseProjectLease(db, { projectId, writer: 'b' });
  });

  it('allows one queued or running run per project', async () => {
    const [r] = await db
      .insert(runs)
      .values({ projectId, kind: 'edit', status: 'running' })
      .returning();
    await expect(
      db.insert(runs).values({ projectId, kind: 'edit', status: 'running' }),
    ).rejects.toThrow();
    await expect(
      db.insert(runs).values({ projectId, kind: 'edit', status: 'queued' }),
    ).rejects.toThrow();
    await db.update(runs).set({ status: 'succeeded' }).where(eq(runs.id, r!.id));
    await db.insert(runs).values({ projectId, kind: 'edit', status: 'queued' });
  });

  it('appends run events in order and notifies listeners', async () => {
    const [r] = await db
      .insert(runs)
      .values({ projectId, kind: 'plan', status: 'succeeded' })
      .returning();
    const listener = new pg.Client({ connectionString: url });
    await listener.connect();
    const notes: string[] = [];
    listener.on('notification', (n) => notes.push(n.payload ?? ''));
    await listener.query(`LISTEN ${RUN_EVENTS_CHANNEL}`);

    const seqs = await Promise.all([
      appendRunEvent(db, r!.id, { type: 'status', status: 'running' }),
      appendRunEvent(db, r!.id, { type: 'text_delta', delta: 'hi' }),
      appendRunEvent(db, r!.id, { type: 'done' }),
    ]);
    expect([...seqs].sort()).toEqual([1, 2, 3]);
    await new Promise((res) => setTimeout(res, 200));
    await listener.end();
    expect(notes.filter((n) => n.includes(r!.id))).toHaveLength(3);
  });

  it('keeps version history linear', async () => {
    const [v1] = await db
      .insert(versions)
      .values({ projectId, number: 1, source: 'generate', manifest: {} })
      .returning();
    await expect(
      db.insert(versions).values({ projectId, number: 2, source: 'manual', manifest: {} }),
    ).rejects.toMatchObject(PARENT_UNIQUE);
    await db
      .insert(versions)
      .values({ projectId, number: 2, parentId: v1!.id, source: 'manual', manifest: {} });
    await expect(
      db
        .insert(versions)
        .values({ projectId, number: 3, parentId: v1!.id, source: 'manual', manifest: {} }),
    ).rejects.toMatchObject(PARENT_UNIQUE);
  });

  it('requires an explicit kit version (no default)', async () => {
    await expect(
      pool.query(`INSERT INTO projects (slug, name, owner_id) VALUES ($1, 'K', $2)`, [
        `k-${userId.slice(0, 8)}`,
        userId,
      ]),
    ).rejects.toMatchObject({ code: '23502', column: 'kit_version' });
  });

  it('stores the migration 0003 columns and enum value', async () => {
    const [model] = await db
      .insert(aiModels)
      .values({
        provider: 'openai',
        modelId: `m-${randomUUID()}`,
        inputPricePerMtok: '1',
        outputPricePerMtok: '2',
      })
      .returning();
    const [failed] = await db
      .insert(runs)
      .values({ projectId, kind: 'edit', status: 'failed', aiModelId: model!.id })
      .returning();
    const [retry] = await db
      .insert(runs)
      .values({
        projectId,
        kind: 'edit',
        status: 'failed',
        aiModelId: model!.id,
        retryOfRunId: failed!.id,
      })
      .returning();
    expect(retry).toMatchObject({ aiModelId: model!.id, retryOfRunId: failed!.id });

    const { id: versionId } = await createVersion(db, {
      projectId,
      files: new Map([['src/m.ts', 'm']]),
      source: 'ai_run',
      summary: 'm',
      authorId: null,
    });
    const [link] = await db
      .insert(shareLinks)
      .values({ projectId, tokenHash: randomUUID(), expiresAt: new Date(), versionId })
      .returning();
    expect(link!.versionId).toBe(versionId);

    const [dep] = await db
      .insert(deployments)
      .values({ projectId, versionId, path: 'x/1', status: 'pruned' })
      .returning();
    expect(dep!.status).toBe('pruned');

    await db.delete(runs).where(eq(runs.id, failed!.id));
    const [after] = await db.select().from(runs).where(eq(runs.id, retry!.id));
    expect(after!.retryOfRunId).toBeNull();

    await db.insert(githubRepos).values({ projectId, owner: 'o', name: `r-${projectId}` });
    const [p2] = await db
      .insert(projects)
      .values({
        slug: `t2-${projectId.slice(0, 8)}`,
        name: 'T2',
        ownerId: userId,
        kitVersion: '0.0.0',
      })
      .returning();
    await expect(
      db.insert(githubRepos).values({ projectId: p2!.id, owner: 'o', name: `r-${projectId}` }),
    ).rejects.toMatchObject({ cause: { constraint: 'github_repos_owner_name_uq' } });
  });
});

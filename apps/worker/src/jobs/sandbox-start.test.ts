// D26: sandbox-start records the answer the session route waits for. Runs only with TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, projects, projectState, readDevSlot, requestDevSlot, user } from '@page-flow/db';
import type { Ctx } from './run.js';

const docker = vi.hoisted(() => ({ startDevContainer: vi.fn() }));
vi.mock('../sandbox/docker.js', () => docker);
vi.mock('../env.js', () => ({ env: {} }));

const { handleSandboxStart } = await import('./sandbox-start.js');
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('sandbox-start (D26)', () => {
  const { db, pool } = createDb(url ?? '');
  const ctx = {
    db,
    boss: { send: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Ctx;
  const userId = randomUUID();
  let projectId = '';

  beforeAll(async () => {
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
  });
  afterAll(() => pool.end());

  beforeEach(async () => {
    vi.clearAllMocks();
    const [p] = await db
      .insert(projects)
      .values({
        slug: `p-${randomUUID().slice(0, 8)}`,
        name: 'P',
        ownerId: userId,
        kitVersion: '0.0.0-fixture',
      })
      .returning();
    projectId = p!.id;
    await db.insert(projectState).values({ projectId });
  });

  it.each(['dev', 'built'] as const)('records %s after the request', async (mode) => {
    const asked = await requestDevSlot(db, projectId);
    expect(await readDevSlot(db, projectId)).toMatchObject({ status: 'pending' });
    docker.startDevContainer.mockResolvedValue({ name: 'pf-dev-x', mode });
    await handleSandboxStart(ctx, { projectId });
    const slot = await readDevSlot(db, projectId);
    expect(slot.status).toBe(mode);
    expect(slot.at!.getTime()).toBeGreaterThanOrEqual(asked.getTime());
  });

  it('answers built when the container fails to start, and still fails the job', async () => {
    await requestDevSlot(db, projectId);
    docker.startDevContainer.mockRejectedValue(new Error('docker down'));
    await expect(handleSandboxStart(ctx, { projectId })).rejects.toThrow('docker down');
    expect((await readDevSlot(db, projectId)).status).toBe('built');
  });
});

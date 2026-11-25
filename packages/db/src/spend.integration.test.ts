// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, llmCalls, projects, runs, user, userSpendTodayUsd } from './index.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('userSpendTodayUsd', () => {
  const { db, pool } = createDb(url ?? '');
  const spender = randomUUID();
  const other = randomUUID();
  const idle = randomUUID();

  beforeAll(async () => {
    await db
      .insert(user)
      .values([spender, other, idle].map((id) => ({ id, name: 'U', email: `${id}@example.com` })));
    const [p] = await db
      .insert(projects)
      .values({
        slug: `s-${spender.slice(0, 8)}`,
        name: 'S',
        ownerId: spender,
        kitVersion: '0.0.0',
      })
      .returning();
    // Finished runs so the one-active-run-per-project index does not get in the way.
    const [mine, theirs] = await db
      .insert(runs)
      .values([
        { projectId: p!.id, kind: 'edit', status: 'succeeded', createdBy: spender },
        { projectId: p!.id, kind: 'edit', status: 'succeeded', createdBy: other },
      ])
      .returning();
    const now = new Date();
    const utcMidnight = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const call = { provider: 'p', model: 'm', latencyMs: 1 };
    await db.insert(llmCalls).values([
      { ...call, runId: mine!.id, costUsd: '0.25' },
      { ...call, runId: mine!.id, costUsd: '1.5' },
      { ...call, runId: mine!.id, costUsd: '7', createdAt: new Date(utcMidnight.getTime() - 1000) },
      { ...call, runId: theirs!.id, costUsd: '3' },
    ]);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('sums only that user’s calls since 00:00 UTC', async () => {
    expect(await userSpendTodayUsd(db, spender)).toBeCloseTo(1.75, 6);
    expect(await userSpendTodayUsd(db, other)).toBeCloseTo(3, 6);
  });

  it('returns 0 for a user with no calls today', async () => {
    expect(await userSpendTodayUsd(db, idle)).toBe(0);
  });
});

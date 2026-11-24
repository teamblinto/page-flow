// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { intakeRunInputSchema } from '@page-flow/shared';
import { assets, createDb, projects, runs, user } from './index.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('intake db contract', () => {
  const { db, pool } = createDb(url ?? '');
  const userId = randomUUID();
  let projectId = '';

  beforeAll(async () => {
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
    const [p] = await db
      .insert(projects)
      .values({ slug: `i-${userId.slice(0, 8)}`, name: 'I', ownerId: userId, kitVersion: '0.0.0' })
      .returning();
    projectId = p!.id;
  });

  afterAll(async () => {
    await pool.end();
  });

  it('creates assets as pending and only accepts known statuses', async () => {
    const values = {
      projectId,
      hash: 'h',
      size: 1,
      mime: 'image/png',
      filename: 'a.png',
      path: 'p',
    };
    const [a] = await db.insert(assets).values(values).returning();
    expect(a).toMatchObject({ status: 'pending', processedHash: null, processedMime: null });
    const [ready] = await db
      .update(assets)
      .set({ status: 'ready', processedHash: 'p', processedMime: 'image/png' })
      .where(eq(assets.id, a!.id))
      .returning();
    expect(ready).toMatchObject({ hash: 'h', processedHash: 'p' });
    await expect(
      pool.query(`UPDATE assets SET status = 'served' WHERE id = $1`, [a!.id]),
    ).rejects.toMatchObject({ code: '22P02' });
  });

  it('stores intake input on the run', async () => {
    const input = intakeRunInputSchema.parse({ text: 'We sell anvils', assetIds: [randomUUID()] });
    const [r] = await db
      .insert(runs)
      .values({ projectId, kind: 'intake', status: 'succeeded', input })
      .returning();
    const [row] = await db.select({ input: runs.input }).from(runs).where(eq(runs.id, r!.id));
    expect(intakeRunInputSchema.parse(row!.input)).toEqual(input);
  });
});

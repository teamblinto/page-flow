// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { randomBytes, randomUUID } from 'node:crypto';
import { encryptProviderKey } from '@page-flow/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  auditLog,
  createDb,
  deleteProviderKey,
  getProviderKeyInfo,
  readEncryptedProviderKey,
  setProviderKey,
  user,
  userProviderKeys,
} from './index.js';

const url = process.env.TEST_DATABASE_URL;
const secret = randomBytes(32);

describe.skipIf(!url)('user provider keys', () => {
  const { db, pool } = createDb(url ?? '');
  const alice = randomUUID();
  const bob = randomUUID();
  const save = (userId: string, plaintext: string, provider = 'anthropic') =>
    setProviderKey(db, {
      userId,
      provider,
      encrypted: encryptProviderKey({ plaintext, userId, provider, secret }),
      last4: plaintext.slice(-4),
    });

  beforeAll(async () => {
    await db
      .insert(user)
      .values([alice, bob].map((id) => ({ id, name: 'U', email: `${id}@example.com` })));
  });

  afterAll(async () => {
    await db.delete(user).where(inArray(user.id, [alice, bob]));
    await db.delete(auditLog).where(inArray(auditLog.actorId, [alice, bob]));
    await pool.end();
  });

  it('saves, replaces and reads back only the masked view', async () => {
    const first = await save(alice, 'sk-ant-alice-first-key-aaaa');
    expect(first).toEqual({ provider: 'anthropic', last4: 'aaaa', updatedAt: expect.any(String) });
    const second = await save(alice, 'sk-ant-alice-second-key-bbbb');
    expect(second.last4).toBe('bbbb');
    expect(await getProviderKeyInfo(db, alice, 'anthropic')).toEqual(second);
    const rows = await db.select().from(userProviderKeys).where(eq(userProviderKeys.userId, alice));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('alice-second-key');
  });

  it('one user cannot read or delete another user’s key', async () => {
    await save(alice, 'sk-ant-alice-only-key-cccc', 'openai');
    expect(await getProviderKeyInfo(db, bob, 'openai')).toBeNull();
    expect(await readEncryptedProviderKey(db, bob, 'openai')).toBeNull();
    expect(await deleteProviderKey(db, bob, 'openai')).toBe(false);
    expect((await getProviderKeyInfo(db, alice, 'openai'))?.last4).toBe('cccc');
    // Bob's own delete of nothing writes no audit row.
    expect(await db.select().from(auditLog).where(eq(auditLog.actorId, bob))).toHaveLength(0);
  });

  it('audits set and delete with the provider name only', async () => {
    expect(await deleteProviderKey(db, alice, 'openai')).toBe(true);
    expect(await getProviderKeyInfo(db, alice, 'openai')).toBeNull();
    const rows = await db
      .select({ action: auditLog.action, data: auditLog.data })
      .from(auditLog)
      .where(and(eq(auditLog.actorId, alice)));
    expect(rows.map((r) => r.action).sort()).toEqual([
      'provider_key.deleted',
      'provider_key.set',
      'provider_key.set',
      'provider_key.set',
    ]);
    for (const r of rows) expect(Object.keys(r.data as object)).toEqual(['provider']);
  });

  it('deleting a user deletes their keys', async () => {
    await save(bob, 'sk-ant-bob-key-to-cascade-dddd');
    expect(await getProviderKeyInfo(db, bob, 'anthropic')).not.toBeNull();
    await db.delete(user).where(eq(user.id, bob));
    expect(
      await db.select().from(userProviderKeys).where(eq(userProviderKeys.userId, bob)),
    ).toHaveLength(0);
  });
});

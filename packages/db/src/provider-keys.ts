// Bring-your-own provider keys. Every helper is scoped by userId: the caller passes the signed-in user (web)
// or runs.created_by (worker), never an id taken from a request. Audit rows hold the provider name only.
import type { EncryptedProviderKey, ProviderKeyInfo } from '@page-flow/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from './client.js';
import { auditLog, userProviderKeys } from './schema.js';

const info = (r: { provider: string; last4: string; updatedAt: Date }): ProviderKeyInfo => ({
  provider: r.provider,
  last4: r.last4,
  updatedAt: r.updatedAt.toISOString(),
});

const owned = (userId: string, provider: string) =>
  and(eq(userProviderKeys.userId, userId), eq(userProviderKeys.provider, provider));

/** The masked view of the user's key for `provider`, or null. */
export async function getProviderKeyInfo(
  db: Db,
  userId: string,
  provider: string,
): Promise<ProviderKeyInfo | null> {
  const [row] = await db
    .select({
      provider: userProviderKeys.provider,
      last4: userProviderKeys.last4,
      updatedAt: userProviderKeys.updatedAt,
    })
    .from(userProviderKeys)
    .where(owned(userId, provider));
  return row ? info(row) : null;
}

/** Inserts or replaces the user's key for `provider` and writes `provider_key.set`, in one tx. */
export async function setProviderKey(
  db: Db,
  opts: { userId: string; provider: string; encrypted: EncryptedProviderKey; last4: string },
): Promise<ProviderKeyInfo> {
  const { userId, provider, encrypted, last4 } = opts;
  return db.transaction(async (tx) => {
    const values = { ...encrypted, last4, updatedAt: new Date() };
    const [row] = await tx
      .insert(userProviderKeys)
      .values({ userId, provider, ...values })
      .onConflictDoUpdate({
        target: [userProviderKeys.userId, userProviderKeys.provider],
        set: values,
      })
      .returning();
    await tx
      .insert(auditLog)
      .values({ actorId: userId, action: 'provider_key.set', data: { provider } });
    return info(row!);
  });
}

/** Deletes the user's key for `provider` and writes `provider_key.deleted`; false (and no audit row) when none. */
export async function deleteProviderKey(
  db: Db,
  userId: string,
  provider: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const gone = await tx
      .delete(userProviderKeys)
      .where(owned(userId, provider))
      .returning({ id: userProviderKeys.id });
    if (!gone.length) return false;
    await tx
      .insert(auditLog)
      .values({ actorId: userId, action: 'provider_key.deleted', data: { provider } });
    return true;
  });
}

/** The encrypted row for the worker to decrypt at the moment of use, or null. */
export async function readEncryptedProviderKey(
  db: Db,
  userId: string,
  provider: string,
): Promise<(EncryptedProviderKey & { userId: string; provider: string }) | null> {
  const [row] = await db
    .select({
      userId: userProviderKeys.userId,
      provider: userProviderKeys.provider,
      ciphertext: userProviderKeys.ciphertext,
      iv: userProviderKeys.iv,
      authTag: userProviderKeys.authTag,
      keyVersion: userProviderKeys.keyVersion,
    })
    .from(userProviderKeys)
    .where(owned(userId, provider));
  return row ?? null;
}

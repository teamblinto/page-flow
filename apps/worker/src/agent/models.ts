import type { LanguageModel, LanguageModelUsage } from 'ai';
import { eq } from 'drizzle-orm';
import { aiModels, modelRoles, readEncryptedProviderKey, type Db } from '@page-flow/db';
import {
  decryptProviderKey,
  PROVIDER_KEY_VERSION,
  ProviderKeyDecryptError,
  type EncryptedProviderKey,
  type ModelRole,
  type ProviderKeyRing,
  type RunEvent,
} from '@page-flow/shared';
import { env } from '../env.js';
import { assertBuildable, buildModel, SERVER_KEY_ENV, type KeyedProvider } from './build-model.js';

export { buildModel } from './build-model.js';

export type ModelRecord = typeof aiModels.$inferSelect;
export type KeySource = 'user' | 'server';

type EncryptedRow = EncryptedProviderKey & { userId: string; provider: string };

export type KeyDeps = {
  /** The run creator's encrypted key for `provider`, or null. */
  readUserKey: (userId: string, provider: KeyedProvider) => Promise<EncryptedRow | null>;
  /** The worker env's key for `provider`, if set. */
  serverKey: (provider: KeyedProvider) => string | undefined;
  ring: ProviderKeyRing;
};

/**
 * The API key a model call uses (P13 BYOK): the run creator's own key for the provider, else the server
 * key from the worker env, else an error that says how to fix it. The user key is decrypted here, at the
 * moment of use, and never cached: each call reads and decrypts again. A saved key that cannot be decrypted
 * fails the run rather than quietly spending the server key. Errors never hold a key.
 */
export async function resolveProviderKey(
  provider: KeyedProvider,
  userId: string | null,
  deps: KeyDeps,
): Promise<{ apiKey: string; source: KeySource }> {
  const row = userId ? await deps.readUserKey(userId, provider) : null;
  if (row) {
    try {
      return { apiKey: decryptProviderKey(row, deps.ring), source: 'user' };
    } catch (err) {
      if (!(err instanceof ProviderKeyDecryptError)) throw err;
      throw new Error(
        `Your saved ${provider} API key could not be read. Save it again in Settings → API keys.`,
      );
    }
  }
  const server = deps.serverKey(provider);
  if (server) return { apiKey: server, source: 'server' };
  throw new Error(
    `No ${provider} API key is available. Add your own in Settings → API keys, or ask an admin to set ${SERVER_KEY_ENV[provider]} on the worker.`,
  );
}

const envKeyDeps = (db: Db): KeyDeps => ({
  readUserKey: (userId, provider) => readEncryptedProviderKey(db, userId, provider),
  serverKey: (provider) => env[SERVER_KEY_ENV[provider]],
  ring: { [PROVIDER_KEY_VERSION]: env.PROVIDER_KEY_SECRET },
});

/**
 * The model mapped to `role`, or the registry row `aiModelId` when given (a retry on a chosen model, D23),
 * built with the key of `userId` (the run's `created_by`) or the server's. When `emit` is given it records a
 * `key_source` run event naming the provider and the source, never the key.
 */
export async function resolveModel(
  db: Db,
  role: ModelRole,
  opts: {
    userId: string | null;
    aiModelId?: string;
    emit?: (e: RunEvent) => Promise<unknown>;
    deps?: KeyDeps;
  },
): Promise<{ record: ModelRecord; model: LanguageModel; keySource: KeySource }> {
  const { aiModelId } = opts;
  const [record] = aiModelId
    ? await db.select().from(aiModels).where(eq(aiModels.id, aiModelId))
    : (
        await db
          .select({ record: aiModels })
          .from(modelRoles)
          .innerJoin(aiModels, eq(modelRoles.aiModelId, aiModels.id))
          .where(eq(modelRoles.role, role))
      ).map((r) => r.record);
  if (!record) {
    throw new Error(
      aiModelId ? `model ${aiModelId} does not exist` : `no model is configured for role "${role}"`,
    );
  }
  if (!record.enabled) throw new Error(`model ${record.provider}/${record.modelId} is not enabled`);
  const provider = record.provider;
  assertBuildable(provider, role);
  const { apiKey, source } = await resolveProviderKey(
    provider,
    opts.userId,
    opts.deps ?? envKeyDeps(db),
  );
  const model = buildModel(record, role, apiKey);
  await opts.emit?.({ type: 'key_source', provider, source });
  return { record, model, keySource: source };
}

/** USD cost of one call from the registry's per-million-token prices. */
export function costUsd(record: ModelRecord, usage: LanguageModelUsage): number {
  const cached = usage.inputTokenDetails.cacheReadTokens ?? 0;
  const input = (usage.inputTokens ?? 0) - cached;
  const cachedPrice = Number(record.cachedInputPricePerMtok ?? record.inputPricePerMtok);
  return (
    (input * Number(record.inputPricePerMtok) +
      cached * cachedPrice +
      (usage.outputTokens ?? 0) * Number(record.outputPricePerMtok)) /
    1e6
  );
}

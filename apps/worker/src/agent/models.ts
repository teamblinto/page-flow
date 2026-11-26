import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import {
  defaultSettingsMiddleware,
  wrapLanguageModel,
  type LanguageModel,
  type LanguageModelUsage,
} from 'ai';
import { eq } from 'drizzle-orm';
import { aiModels, modelRoles, type Db } from '@page-flow/db';
import type { ModelRole } from '@page-flow/shared';
import { env } from '../env.js';

export type ModelRecord = typeof aiModels.$inferSelect;

/**
 * The SDK model for a registry row. Keys come from the worker env only and never appear in errors.
 * A key is checked only when its provider is used, so a missing optional key never stops the worker.
 * The returned model is the run's model for its whole life: the SDK's own retries (`maxRetries`)
 * repeat the same provider and model, and nothing here falls back to another provider.
 */
export function buildModel(
  record: Pick<ModelRecord, 'provider' | 'modelId'>,
  role: ModelRole,
): LanguageModel {
  // docs/architecture.md: DeepSeek serves text roles only; it has no image input.
  if (record.provider === 'deepseek' && role === 'vision') {
    throw new Error('provider deepseek cannot serve the vision role (no image input)');
  }
  switch (record.provider) {
    case 'anthropic':
      if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set');
      return createAnthropic({ apiKey: env.ANTHROPIC_API_KEY })(record.modelId);
    case 'openai':
      if (!env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is not set');
      // D25: OpenAI stores Responses API requests by default; client material must not stay there.
      return wrapLanguageModel({
        model: createOpenAI({ apiKey: env.OPENAI_API_KEY }).responses(record.modelId),
        middleware: defaultSettingsMiddleware({
          settings: { providerOptions: { openai: { store: false } } },
        }),
      });
    default:
      throw new Error(`unknown provider: ${record.provider}`);
  }
}

/** The model mapped to `role`, or the registry row `aiModelId` when given (a retry on a chosen model, D23). */
export async function resolveModel(
  db: Db,
  role: ModelRole,
  aiModelId?: string,
): Promise<{ record: ModelRecord; model: LanguageModel }> {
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
  return { record, model: buildModel(record, role) };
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

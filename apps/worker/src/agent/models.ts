import { createAnthropic } from '@ai-sdk/anthropic';
import type { LanguageModel, LanguageModelUsage } from 'ai';
import { eq } from 'drizzle-orm';
import { aiModels, modelRoles, type Db } from '@page-flow/db';
import type { ModelRole } from '@page-flow/shared';
import { env } from '../env.js';

export type ModelRecord = typeof aiModels.$inferSelect;

export async function resolveModel(
  db: Db,
  role: ModelRole,
): Promise<{ record: ModelRecord; model: LanguageModel }> {
  const [row] = await db
    .select({ record: aiModels })
    .from(modelRoles)
    .innerJoin(aiModels, eq(modelRoles.aiModelId, aiModels.id))
    .where(eq(modelRoles.role, role));
  if (!row) throw new Error(`no model is configured for role "${role}"`);
  const { record } = row;
  if (!record.enabled) throw new Error(`model ${record.provider}/${record.modelId} is not enabled`);
  if (record.provider !== 'anthropic') throw new Error(`provider not enabled: ${record.provider}`);
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set');
  return { record, model: createAnthropic({ apiKey: env.ANTHROPIC_API_KEY })(record.modelId) };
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

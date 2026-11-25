import { and, eq, gte, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { llmCalls, runs } from './schema.js';

/** Sum of `llm_calls.cost_usd` since 00:00 UTC today across runs created by `userId` (D8). */
export async function userSpendTodayUsd(db: Db, userId: string): Promise<number> {
  const [row] = await db
    .select({ usd: sql<string>`coalesce(sum(${llmCalls.costUsd}), 0)` })
    .from(llmCalls)
    .innerJoin(runs, eq(runs.id, llmCalls.runId))
    .where(
      and(
        eq(runs.createdBy, userId),
        // Explicit UTC so the day boundary does not depend on the session TimeZone.
        gte(
          llmCalls.createdAt,
          sql`date_trunc('day', now() at time zone 'utc') at time zone 'utc'`,
        ),
      ),
    );
  return Number(row?.usd ?? 0);
}

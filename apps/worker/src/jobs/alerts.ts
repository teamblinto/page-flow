import { statfs } from 'node:fs/promises';
import { freemem } from 'node:os';
import { gte, sql } from 'drizzle-orm';
import { llmCalls } from '@page-flow/db';
import { JOBS } from '@page-flow/shared';
import { env } from '../env.js';
import type { Ctx } from './run.js';

const MIN_FREE_MEM = 300 * 1024 ** 2;
const MIN_FREE_DISK_RATIO = 0.1;
const MAX_READY_JOBS = 20;
const MAX_FAILED_JOBS = 5;
const MAX_DAILY_SPEND_USD = 25; // D8
const RENOTIFY_MS = 60 * 60_000;

const lastSentAtByKind = new Map<string, number>();

export async function handleAlerts(ctx: Ctx): Promise<void> {
  const problems: string[] = [];

  const mem = freemem();
  if (mem < MIN_FREE_MEM) problems.push(`Low memory: ${Math.round(mem / 1024 ** 2)} MB free`);

  const fs = await statfs(env.PREVIEWS_DIR);
  const freeRatio = fs.bavail / fs.blocks;
  if (freeRatio < MIN_FREE_DISK_RATIO)
    problems.push(`Low disk: ${(freeRatio * 100).toFixed(1)}% free on previews volume`);

  for (const q of await ctx.boss.getQueues(Object.values(JOBS))) {
    if (q.readyCount > MAX_READY_JOBS)
      problems.push(`Queue ${q.name} backlog: ${q.readyCount} jobs waiting`);
    if (q.failedCount >= MAX_FAILED_JOBS)
      problems.push(`Queue ${q.name} failures: ${q.failedCount} failed jobs`);
  }

  const [spend] = await ctx.db
    .select({ usd: sql<string>`coalesce(sum(${llmCalls.costUsd}), 0)` })
    .from(llmCalls)
    // Same UTC day boundary as `userSpendTodayUsd`, independent of the session TimeZone.
    .where(
      gte(llmCalls.createdAt, sql`date_trunc('day', now() at time zone 'utc') at time zone 'utc'`),
    );
  const usd = Number(spend?.usd ?? 0);
  if (usd > MAX_DAILY_SPEND_USD) problems.push(`AI spend today: $${usd.toFixed(2)}`);

  ctx.log.info(
    { freeMemMb: Math.round(mem / 1024 ** 2), freeDisk: freeRatio, spendUsd: usd, problems },
    'alerts check',
  );

  const now = Date.now();
  const kind = (p: string) => p.split(':')[0]!;
  const fresh = problems.filter((p) => now - (lastSentAtByKind.get(kind(p)) ?? 0) > RENOTIFY_MS);
  if (!fresh.length || !env.GOOGLE_CHAT_WEBHOOK_URL) return;
  const res = await fetch(env.GOOGLE_CHAT_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ text: `page-flow alert\n${fresh.map((p) => `• ${p}`).join('\n')}` }),
  });
  if (!res.ok) throw new Error(`Google Chat webhook returned ${res.status}`);
  for (const p of fresh) lastSentAtByKind.set(kind(p), now);
}

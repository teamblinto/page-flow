// Runs only with TEST_DATABASE_URL pointing at a disposable database (pg-boss creates its own schema).
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { PgBoss } from 'pg-boss';
import { describe, expect, it } from 'vitest';
import { drain, inflightTracker } from './drain.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('worker drain on SIGTERM', () => {
  async function setup(handler: (signal: AbortSignal) => Promise<void>) {
    const boss = new PgBoss(url ?? '');
    boss.on('error', () => {});
    await boss.start();
    const queue = `drain-${randomUUID().slice(0, 8)}`;
    await boss.createQueue(queue, { retryLimit: 0 });
    const inflight = inflightTracker();
    let calls = 0;
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    await boss.work(queue, { pollingIntervalSeconds: 0.5 }, async ([job]) => {
      calls++;
      started();
      if (job) await inflight.track(handler(job.signal));
    });
    const first = (await boss.send(queue, {}))!;
    await running;
    // Queued while the first job runs: a draining worker must not take it.
    const second = (await boss.send(queue, {}))!;
    // A second instance only to read job state after the draining one has closed its pool.
    const reader = new PgBoss(url ?? '');
    reader.on('error', () => {});
    await reader.start();
    const stateOf = async (id: string) => (await reader.getJobById(queue, id))?.state;
    return { boss, inflight, first, second, stateOf, calls: () => calls, reader };
  }

  it('waits for an active job to finish and takes no new job', async () => {
    let finished = false;
    const t = await setup(async () => {
      await sleep(1_500);
      finished = true;
    });

    await drain(t.boss, t.inflight.active, { drainMs: 10_000, settleMs: 1_000 });

    expect(finished).toBe(true);
    expect(await t.stateOf(t.first)).toBe('completed');
    expect(await t.stateOf(t.second)).toBe('created');
    expect(t.calls()).toBe(1);
    await t.reader.stop();
  });

  it('at the drain timeout aborts the job and waits for its failure cleanup', async () => {
    let cleanedUp = false;
    const t = await setup(async (signal) => {
      // A run that outlives the drain: stops on the signal, then records its failure and resets the workspace.
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
      await sleep(500);
      cleanedUp = true;
      throw new Error('aborted by shutdown');
    });

    const started = Date.now();
    await drain(t.boss, t.inflight.active, { drainMs: 1_000, settleMs: 5_000 });

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(cleanedUp).toBe(true);
    expect(await t.stateOf(t.first)).toBe('failed');
    expect(await t.stateOf(t.second)).toBe('created');
    await t.reader.stop();
  });

  it('closes after the settle window even if a handler never returns', async () => {
    const t = await setup(() => new Promise<void>(() => {}));

    const started = Date.now();
    await drain(t.boss, t.inflight.active, { drainMs: 1_000, settleMs: 500 });

    expect(Date.now() - started).toBeLessThan(4_000);
    expect(await t.stateOf(t.first)).toBe('failed');
    await t.reader.stop();
  });
});

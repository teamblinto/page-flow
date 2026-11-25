import { setTimeout as sleep } from 'node:timers/promises';
import type { PgBoss } from 'pg-boss';

// compose.yaml gives the worker stop_grace_period 150s: drain + settle + pool close must fit inside it.
export const DRAIN_TIMEOUT_MS = 120_000;
export const SETTLE_MS = 10_000;

export function inflightTracker() {
  const active = new Set<Promise<unknown>>();
  return {
    active,
    track<T>(p: Promise<T>): Promise<T> {
      active.add(p);
      void p.then(
        () => active.delete(p),
        () => active.delete(p),
      );
      return p;
    },
  };
}

/**
 * Stops fetching, waits up to `drainMs` for active handlers, then lets pg-boss fail and abort the rest.
 * Aborted handlers still record their failure and reset the workspace, so they get `settleMs` with
 * both pools open before the boss pool closes.
 */
export async function drain(
  boss: Pick<PgBoss, 'stop'>,
  active: Set<Promise<unknown>>,
  { drainMs = DRAIN_TIMEOUT_MS, settleMs = SETTLE_MS } = {},
): Promise<void> {
  await boss.stop({ graceful: true, timeout: drainMs, close: false });
  const ac = new AbortController();
  await Promise.race([
    Promise.allSettled([...active]),
    sleep(settleMs, undefined, { signal: ac.signal }).catch(() => {}),
  ]);
  ac.abort();
  await boss.stop({ close: true });
}

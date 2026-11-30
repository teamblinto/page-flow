/**
 * Sliding-window rate limit held in this process's memory. Enough for one `web` container (the platform runs
 * one); a second instance would give each its own window, and a restart clears it.
 */
export function createRateLimiter(opts: { limit: number; windowMs: number; now?: () => number }) {
  const { limit, windowMs, now = Date.now } = opts;
  const hits = new Map<string, number[]>();
  return {
    /** Counts one attempt for `key`; refused attempts are not counted. */
    take(key: string): { ok: true } | { ok: false; retryAfterSec: number } {
      const t = now();
      for (const [k, times] of hits) {
        // Drops expired entries, so idle users do not accumulate.
        if (times[times.length - 1]! <= t - windowMs) hits.delete(k);
      }
      const recent = (hits.get(key) ?? []).filter((x) => x > t - windowMs);
      if (recent.length >= limit) {
        hits.set(key, recent);
        return {
          ok: false,
          retryAfterSec: Math.max(1, Math.ceil((recent[0]! + windowMs - t) / 1000)),
        };
      }
      recent.push(t);
      hits.set(key, recent);
      return { ok: true };
    },
  };
}

import { describe, expect, it } from 'vitest';
import { createRateLimiter } from './rate-limit';

describe('createRateLimiter', () => {
  it('allows `limit` attempts per sliding window per key', () => {
    let t = 0;
    const rl = createRateLimiter({ limit: 5, windowMs: 60_000, now: () => t });
    for (let i = 0; i < 5; i++) {
      expect(rl.take('a').ok).toBe(true);
      t += 1000;
    }
    expect(rl.take('a')).toEqual({ ok: false, retryAfterSec: 55 });
    expect(rl.take('b').ok).toBe(true);
    // The first attempt (t=0) leaves the window at t=60s; refused attempts did not count.
    t = 60_000;
    expect(rl.take('a').ok).toBe(true);
    expect(rl.take('a').ok).toBe(false);
  });
});

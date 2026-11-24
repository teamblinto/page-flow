import { describe, expect, it } from 'vitest';
import { UPLOAD_TIMEOUT_MS, isPolling, reconcileUploads } from './uploads';

const a = { id: 'a', filename: 'a.pdf', since: 0 };
const b = { id: 'b', filename: 'b.png', since: 30_000 };

describe('reconcileUploads', () => {
  it('drops uploads that are now ready and keeps the rest waiting', () => {
    expect(reconcileUploads([a, b], new Set(['a']), 40_000)).toEqual([b]);
  });

  it('marks an upload timed out once the deadline passes', () => {
    expect(reconcileUploads([a, b], new Set(), UPLOAD_TIMEOUT_MS)).toEqual([
      { ...a, timedOut: true },
      b,
    ]);
    expect(reconcileUploads([a], new Set(), UPLOAD_TIMEOUT_MS - 1)).toEqual([a]);
  });

  it('still drops a timed-out upload that later becomes ready', () => {
    expect(reconcileUploads([{ ...a, timedOut: true }], new Set(['a']), 0)).toEqual([]);
  });
});

describe('isPolling', () => {
  it('polls only while some upload is still waiting', () => {
    expect(isPolling([])).toBe(false);
    expect(isPolling([{ ...a, timedOut: true }])).toBe(false);
    expect(isPolling([{ ...a, timedOut: true }, b])).toBe(true);
  });
});

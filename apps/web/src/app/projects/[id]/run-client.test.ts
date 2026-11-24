import { describe, expect, it } from 'vitest';
import { parseRunEvent } from './run-client';

describe('parseRunEvent', () => {
  it('parses a known event', () => {
    expect(parseRunEvent('{"type":"done"}')).toEqual({ type: 'done' });
  });

  it('returns null for bad JSON or an unknown event', () => {
    expect(parseRunEvent('{oops')).toBeNull();
    expect(parseRunEvent('{"type":"nope"}')).toBeNull();
  });
});

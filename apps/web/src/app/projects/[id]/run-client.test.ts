import { describe, expect, it } from 'vitest';
import { describe as describeEvent, parseRunEvent } from './run-client';

describe('parseRunEvent', () => {
  it('parses a known event', () => {
    expect(parseRunEvent('{"type":"done"}')).toEqual({ type: 'done' });
  });

  it('returns null for bad JSON or an unknown event', () => {
    expect(parseRunEvent('{oops')).toBeNull();
    expect(parseRunEvent('{"type":"nope"}')).toBeNull();
  });
});

describe('describe', () => {
  it('shows a contrast adjustment with both colours and ratios', () => {
    expect(
      describeEvent({
        type: 'contrast_adjusted',
        token: 'color.primary',
        original: '#4da6ff',
        adjusted: '#1a4d80',
        ratioBefore: 2.5,
        ratioAfter: 4.6,
      }),
    ).toBe('Contrast: color.primary #4da6ff → #1a4d80 (2.50:1 → 4.60:1)');
  });

  it('says whose key a run used, without any key', () => {
    expect(describeEvent({ type: 'key_source', provider: 'anthropic', source: 'user' })).toBe(
      'Using your anthropic key',
    );
    expect(describeEvent({ type: 'key_source', provider: 'openai', source: 'server' })).toBe(
      'Using the server openai key',
    );
  });

  it('shows which kit component a Figma section became', () => {
    expect(describeEvent({ type: 'figma_section_mapped', index: 0, target: 'Hero' })).toBe(
      'Section 1 → Hero',
    );
    expect(describeEvent({ type: 'figma_section_mapped', index: 2, target: 'custom' })).toBe(
      'Section 3 → custom section',
    );
  });
});

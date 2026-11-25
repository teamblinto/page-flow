import { describe, expect, it } from 'vitest';
import { approveErrorMessage, contrastRows, parseSpec } from './plan-review';

const spec = {
  schemaVersion: 1,
  sections: [{ component: 'Hero', props: { title: 'Hi' } }],
  theme: {
    color: {
      primary: { value: '#1a4d80', original: '#4da6ff' },
      accent: { value: '#222222', original: '#ffff00' },
      background: { value: '#ffffff' },
    },
  },
};

describe('parseSpec', () => {
  it('parses a valid spec and rejects anything else', () => {
    expect(parseSpec(spec)?.sections[0]?.component).toBe('Hero');
    expect(parseSpec({ sections: [] })).toBeNull();
    expect(parseSpec(null)).toBeNull();
  });
});

describe('contrastRows', () => {
  it('lists only tokens with an original and attaches ratios from run events', () => {
    const rows = contrastRows(parseSpec(spec)!, [
      {
        type: 'contrast_adjusted',
        token: 'color.primary',
        original: '#4da6ff',
        adjusted: '#1a4d80',
        ratioBefore: 2.54,
        ratioAfter: 4.61,
      },
      {
        type: 'contrast_fallback',
        token: 'color.accent',
        original: '#ffff00',
        fallback: '#222222',
      },
    ]);
    expect(rows).toEqual([
      {
        token: 'color.primary',
        original: '#4da6ff',
        value: '#1a4d80',
        fallback: false,
        ratio: '2.54:1 → 4.61:1',
      },
      { token: 'color.accent', original: '#ffff00', value: '#222222', fallback: true, ratio: null },
    ]);
  });

  it('keeps a row without a matching event', () => {
    expect(contrastRows(parseSpec(spec)!, [])[0]).toMatchObject({ ratio: null, fallback: false });
  });
});

describe('approveErrorMessage', () => {
  it('explains a 404 as an already approved or replaced plan', () => {
    expect(approveErrorMessage('not_found')).toMatch(/already approved or replaced/);
    expect(approveErrorMessage('HTTP 500')).toBe('Could not approve the plan.');
  });
});

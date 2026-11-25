import { describe, expect, it } from 'vitest';
import { PAGE_SPEC_SCHEMA_VERSION, pageSpecSchema, runEventSchema } from './index.js';

const spec = {
  schemaVersion: PAGE_SPEC_SCHEMA_VERSION,
  sections: [
    { component: 'Hero', props: { headline: 'Spring sale' } },
    { component: 'Faq', props: { items: [] } },
  ],
  theme: {
    color: { primary: { value: '#0050a8', original: '#0a84ff' }, text: { value: '#111111' } },
    font: { body: { value: 'system-ui, sans-serif' } },
  },
};

describe('pageSpecSchema', () => {
  it('parses a spec and keeps section order and unknown props as-is', () => {
    const s = pageSpecSchema.parse(spec);
    expect(s.sections.map((x) => x.component)).toEqual(['Hero', 'Faq']);
    expect(s.sections[0]!.props).toEqual({ headline: 'Spring sale' });
    expect(s.theme.color!.primary).toEqual({ value: '#0050a8', original: '#0a84ff' });
  });
  it('requires props on every section', () => {
    const noProps = { ...spec, sections: [{ component: 'Hero' }] };
    expect(pageSpecSchema.safeParse(noProps).success).toBe(false);
  });
  it.each([
    ['another schema version', { ...spec, schemaVersion: 2 }],
    ['no sections', { ...spec, sections: [] }],
    ['an empty component name', { ...spec, sections: [{ component: '', props: {} }] }],
    ['an unknown key', { ...spec, extra: true }],
    ['a bare string token', { ...spec, theme: { color: { primary: '#000000' } } }],
    [
      'a non-hex original',
      { ...spec, theme: { color: { primary: { value: 'red', original: 'red' } } } },
    ],
  ])('rejects %s', (_, bad) => {
    expect(pageSpecSchema.safeParse(bad).success).toBe(false);
  });
});

describe('contrast run events (D19)', () => {
  it('parses contrast_adjusted and contrast_fallback', () => {
    const adjusted = {
      type: 'contrast_adjusted',
      token: 'color.primary',
      original: '#0a84ff',
      adjusted: '#0050a8',
      ratioBefore: 3.6,
      ratioAfter: 4.6,
    };
    const fallback = {
      type: 'contrast_fallback',
      token: 'color.primary',
      original: '#ffff00',
      fallback: '#0a84ff',
    };
    expect(runEventSchema.parse(adjusted)).toEqual(adjusted);
    expect(runEventSchema.parse(fallback)).toEqual(fallback);
    expect(runEventSchema.safeParse({ ...adjusted, ratioAfter: 'high' }).success).toBe(false);
  });
});

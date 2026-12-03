import { describe, expect, it } from 'vitest';
import {
  PAGE_SPEC_MAX_PROPS_JSON,
  PAGE_SPEC_SCHEMA_VERSION,
  pageSpecSchema,
  runEventSchema,
} from './index.js';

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
  it('accepts no sections (an all-custom Figma import, D29g)', () => {
    expect(pageSpecSchema.safeParse({ ...spec, sections: [] }).success).toBe(true);
  });
  it.each([
    ['another schema version', { ...spec, schemaVersion: 2 }],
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

describe('pageSpecSchema size caps', () => {
  const tokens = (n: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`t${i}`, { value: '#000000' }]));
  const groups = (n: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`g${i}`, tokens(1)]));
  const section = { component: 'Hero', props: {} };
  const ok = (patch: object) => pageSpecSchema.safeParse({ ...spec, ...patch }).success;

  it('caps sections at 30', () => {
    expect(ok({ sections: Array(30).fill(section) })).toBe(true);
    expect(ok({ sections: Array(31).fill(section) })).toBe(false);
  });
  it('caps theme at 10 groups and 50 tokens per group', () => {
    expect(ok({ theme: groups(10) })).toBe(true);
    expect(ok({ theme: groups(11) })).toBe(false);
    expect(ok({ theme: { color: tokens(50) } })).toBe(true);
    expect(ok({ theme: { color: tokens(51) } })).toBe(false);
  });
  it('caps component name, key names and token values', () => {
    expect(ok({ sections: [{ component: 'x'.repeat(101), props: {} }] })).toBe(false);
    expect(ok({ theme: { ['g'.repeat(101)]: tokens(1) } })).toBe(false);
    expect(ok({ theme: { color: { ['t'.repeat(101)]: { value: '#000000' } } } })).toBe(false);
    expect(ok({ theme: { color: { a: { value: 'x'.repeat(501) } } } })).toBe(false);
  });
  it('caps props JSON length', () => {
    const big = { text: 'x'.repeat(PAGE_SPEC_MAX_PROPS_JSON) };
    expect(ok({ sections: [{ component: 'Hero', props: big }] })).toBe(false);
    const fits = { text: 'x'.repeat(PAGE_SPEC_MAX_PROPS_JSON - 20) };
    expect(ok({ sections: [{ component: 'Hero', props: fits }] })).toBe(true);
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
  it.each([
    { ratioBefore: 0 },
    { ratioAfter: -1 },
    { original: 'blue' },
    { adjusted: '#fff' },
    { token: '' },
  ])('rejects contrast_adjusted with %j', (patch) => {
    const ev = {
      type: 'contrast_adjusted',
      token: 'color.primary',
      original: '#0a84ff',
      adjusted: '#0050a8',
      ratioBefore: 3.6,
      ratioAfter: 4.6,
      ...patch,
    };
    expect(runEventSchema.safeParse(ev).success).toBe(false);
  });
  it('rejects contrast_fallback with a non-hex fallback', () => {
    const ev = {
      type: 'contrast_fallback',
      token: 'color.primary',
      original: '#ffff00',
      fallback: 'var(--x)',
    };
    expect(runEventSchema.safeParse(ev).success).toBe(false);
  });
});

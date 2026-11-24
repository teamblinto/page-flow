import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { catalogSchema, kitVersionSchema, themeTokensSchema } from './index.js';

const heroProps = z.object({ headline: z.string().max(80), ctaLabel: z.string().optional() });

const fixture = {
  kitVersion: '1.4.0',
  components: [
    {
      name: 'Hero',
      whenToUse: 'Top of the page: headline and one call to action.',
      propsSchema: z.toJSONSchema(heroProps),
      exampleProps: { headline: 'Spring sale' },
    },
  ],
};

describe('catalogSchema', () => {
  it('parses a fixture catalogue', () => {
    const c = catalogSchema.parse(fixture);
    expect(c.components[0]!.propsSchema).toMatchObject({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
    });
  });
  it('rejects a component with no propsSchema', () => {
    const { propsSchema: _, ...noSchema } = fixture.components[0]!;
    expect(catalogSchema.safeParse({ ...fixture, components: [noSchema] }).success).toBe(false);
  });
  it.each([null, 'object', [], 1])('rejects propsSchema %j', (propsSchema) => {
    const comp = { ...fixture.components[0]!, propsSchema };
    expect(catalogSchema.safeParse({ ...fixture, components: [comp] }).success).toBe(false);
  });
  it('rejects duplicate component names and a non-semver kitVersion', () => {
    const dup = { ...fixture, components: [fixture.components[0]!, fixture.components[0]!] };
    expect(catalogSchema.safeParse(dup).success).toBe(false);
    expect(catalogSchema.safeParse({ ...fixture, kitVersion: 'latest' }).success).toBe(false);
  });
});

describe('kitVersionSchema', () => {
  it.each(['0.0.0', '1.4.0', '10.20.30', '2.0.0-rc.1', '1.0.0-alpha-2'])('accepts %s', (v) => {
    expect(kitVersionSchema.parse(v)).toBe(v);
  });
  it.each([
    'latest',
    '^1.4.0',
    '~1.4.0',
    '>=1.4.0',
    '1.4',
    '1.x',
    '*',
    'v1.4.0',
    '01.4.0',
    '1.4.0 - 2.0.0',
    '1.4.0+build.1',
    '',
  ])('rejects %j', (v) => {
    expect(kitVersionSchema.safeParse(v).success).toBe(false);
  });
});

describe('themeTokensSchema', () => {
  it('parses string-valued token groups', () => {
    const tokens = { color: { primary: '#0a84ff' }, radius: { md: '8px' } };
    expect(themeTokensSchema.parse(tokens)).toEqual(tokens);
  });
  it('rejects non-string token values', () => {
    expect(themeTokensSchema.safeParse({ spacing: { md: 8 } }).success).toBe(false);
  });
});

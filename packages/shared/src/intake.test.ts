import { describe, expect, it } from 'vitest';
import {
  JOBS,
  PAGE_BRIEF_SCHEMA_VERSION,
  assetProcessPayloadSchema,
  intakeRunInputSchema,
  pageBriefSchema,
  parsedDocSchema,
} from './index.js';

const ID = '3f1c2b9e-8d4a-4c1e-9b2f-1a2b3c4d5e6f';
const minimal = {
  schemaVersion: 1,
  businessName: 'Acme',
  summary: 'We sell anvils.',
  goal: 'Book a demo',
};

describe('pageBriefSchema', () => {
  it('accepts a minimal brief and defaults arrays to []', () => {
    const b = pageBriefSchema.parse(minimal);
    expect(PAGE_BRIEF_SCHEMA_VERSION).toBe(1);
    expect(b).toMatchObject({
      keyMessages: [],
      offerings: [],
      proof: [],
      faqs: [],
      constraints: [],
      openQuestions: [],
      assetIds: [],
    });
    expect(b.brand).toBeUndefined();
  });

  it('accepts a full brief', () => {
    const full = {
      ...minimal,
      audience: 'Road runners',
      tone: 'Dry',
      primaryCta: { label: 'Book', href: 'https://acme.example/demo' },
      keyMessages: ['Heavy'],
      offerings: [{ name: 'Anvil', description: '50 kg' }],
      proof: [
        { kind: 'stat', text: '99% drop rate' },
        { kind: 'testimonial', text: 'Wow', attribution: 'W. E. Coyote' },
      ],
      faqs: [{ question: 'Shipping?', answer: 'By catapult.' }],
      constraints: ['No red'],
      openQuestions: ['Pricing?'],
      assetIds: [ID],
      brand: { colors: ['#0a84ff', '#FFFFFF'], fonts: ['Inter'], logoAssetId: ID },
    };
    expect(pageBriefSchema.parse(full)).toEqual(full);
    for (const href of ['mailto:a@b.c', 'tel:+15551234', '#pricing', 'http://x.y'])
      expect(
        pageBriefSchema.safeParse({ ...minimal, primaryCta: { label: 'Go', href } }).success,
      ).toBe(true);
  });

  it('rejects unknown keys, including nested ones', () => {
    expect(pageBriefSchema.safeParse({ ...minimal, extra: 1 }).success).toBe(false);
    expect(
      pageBriefSchema.safeParse({ ...minimal, brand: { colors: [], fonts: [], x: 1 } }).success,
    ).toBe(false);
  });

  it('rejects another schema version and missing required fields', () => {
    expect(pageBriefSchema.safeParse({ ...minimal, schemaVersion: 2 }).success).toBe(false);
    expect(pageBriefSchema.safeParse({ ...minimal, goal: '' }).success).toBe(false);
  });

  it.each(['#fff', '0a84ff', '#0a84fg', 'red', '#0a84ff00'])('rejects colour %j', (c) => {
    expect(pageBriefSchema.safeParse({ ...minimal, brand: { colors: [c] } }).success).toBe(false);
  });

  it.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    ' https://x.y',
    'data:text/html,hi',
    'vbscript:x',
    '//evil.example',
    'https://x.y/a b',
  ])('rejects href %j', (href) => {
    expect(
      pageBriefSchema.safeParse({ ...minimal, primaryCta: { label: 'Go', href } }).success,
    ).toBe(false);
  });

  it('rejects over-length fields and over-long arrays', () => {
    const bad = [
      { businessName: 'x'.repeat(201) },
      { summary: 'x'.repeat(2001) },
      { goal: 'x'.repeat(501) },
      { primaryCta: { label: 'x'.repeat(61) } },
      { primaryCta: { label: 'Go', href: `https://x.y/${'a'.repeat(2048)}` } },
      { keyMessages: Array(13).fill('m') },
      { keyMessages: ['x'.repeat(501)] },
      { assetIds: Array(51).fill(ID) },
      { brand: { colors: Array(9).fill('#000000') } },
      { brand: { fonts: ['a', 'b', 'c', 'd', 'e'] } },
    ];
    for (const patch of bad)
      expect(pageBriefSchema.safeParse({ ...minimal, ...patch }).success).toBe(false);
  });
});

describe('parsedDocSchema', () => {
  it('accepts a parsed doc and rejects a bad kind', () => {
    const doc = { assetId: ID, kind: 'pdf', text: 'hi', truncated: false, meta: { pages: 2 } };
    expect(parsedDocSchema.parse(doc)).toEqual(doc);
    expect(parsedDocSchema.safeParse({ ...doc, kind: 'html' }).success).toBe(false);
    expect(parsedDocSchema.safeParse({ ...doc, meta: { pages: 1.5 } }).success).toBe(false);
  });
});

describe('intakeRunInputSchema', () => {
  it('needs text or at least one asset', () => {
    expect(intakeRunInputSchema.safeParse({ text: 'brief' }).success).toBe(true);
    expect(intakeRunInputSchema.safeParse({ assetIds: [ID] }).success).toBe(true);
    for (const bad of [{}, { text: '   ' }, { assetIds: [] }, { text: '', assetIds: [] }])
      expect(intakeRunInputSchema.safeParse(bad).success).toBe(false);
  });
  it('caps text and asset count', () => {
    expect(intakeRunInputSchema.safeParse({ text: 'x'.repeat(50_001) }).success).toBe(false);
    expect(intakeRunInputSchema.safeParse({ assetIds: Array(21).fill(ID) }).success).toBe(false);
    expect(intakeRunInputSchema.safeParse({ assetIds: ['nope'] }).success).toBe(false);
  });
});

describe('asset-process job', () => {
  it('is named and parses its payload', () => {
    expect(JOBS.assetProcess).toBe('asset-process');
    expect(assetProcessPayloadSchema.parse({ projectId: ID, assetId: ID })).toEqual({
      projectId: ID,
      assetId: ID,
    });
    expect(assetProcessPayloadSchema.safeParse({ projectId: ID }).success).toBe(false);
  });
});

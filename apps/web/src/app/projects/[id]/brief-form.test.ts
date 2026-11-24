import { describe, expect, it } from 'vitest';
import { type PageBrief, pageBriefSchema } from '@page-flow/shared';
import { buildIntakeInput, emptyForm, formToBrief, issueFor, toIssues, toForm } from './brief-form';

const ID = '3f1c2b9e-8d4a-4c1e-9b2f-1a2b3c4d5e6f';

const full: PageBrief = pageBriefSchema.parse({
  schemaVersion: 1,
  businessName: 'Acme',
  summary: 'We sell anvils.',
  goal: 'Book a demo',
  audience: 'Coyotes',
  tone: 'Dry',
  primaryCta: { label: 'Book', href: 'https://acme.test/demo' },
  keyMessages: ['Heavy', 'Reliable'],
  offerings: [{ name: 'Anvil', description: '' }],
  proof: [{ kind: 'stat', text: '99% drop rate' }],
  faqs: [{ question: 'Heavy?', answer: 'Very.' }],
  constraints: ['No puns'],
  openQuestions: ['Price?'],
  assetIds: [ID],
  brand: { colors: ['#ff0000'], fonts: ['Inter'], logoAssetId: ID },
});

describe('brief form', () => {
  it('round-trips a full brief', () => {
    const r = formToBrief(toForm(full));
    expect(r.success && r.data).toEqual(full);
  });

  it('drops empty optional fields and blank list entries', () => {
    const form = {
      ...emptyForm(),
      businessName: 'Acme',
      summary: 'S',
      goal: 'G',
      keyMessages: 'one\n\n  \ntwo ',
      offerings: [{ name: '', description: '' }],
      proof: [{ kind: 'other' as const, text: 'x', attribution: '' }],
    };
    const r = formToBrief(form);
    expect(r.success && r.data).toEqual(
      pageBriefSchema.parse({
        schemaVersion: 1,
        businessName: 'Acme',
        summary: 'S',
        goal: 'G',
        keyMessages: ['one', 'two'],
        proof: [{ kind: 'other', text: 'x' }],
      }),
    );
  });

  it('reports schema errors with dotted paths', () => {
    const r = formToBrief({ ...toForm(full), goal: ' ', ctaHref: 'javascript:alert(1)' });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(toIssues(r.error.issues).map((i) => i.path)).toEqual(['goal', 'primaryCta.href']);
  });

  it('starts empty when there is no brief', () => {
    expect(toForm(null)).toEqual(emptyForm());
  });
});

describe('issueFor', () => {
  const issues = [
    { path: 'goal', message: 'Too short' },
    { path: 'offerings.0.name', message: 'Required' },
    { path: 'goalie', message: 'Other field' },
  ];
  it('matches the field and nested paths only', () => {
    expect(issueFor(issues, 'goal')).toBe('Too short');
    expect(issueFor(issues, 'offerings')).toBe('Required');
    expect(issueFor(issues, 'summary')).toBeUndefined();
  });
});

describe('buildIntakeInput', () => {
  it('trims text and omits empty parts', () => {
    expect(buildIntakeInput('  hi  ', [])).toEqual({ success: true, data: { text: 'hi' } });
    expect(buildIntakeInput(' ', [ID])).toEqual({ success: true, data: { assetIds: [ID] } });
  });

  it('needs text or an asset', () => {
    expect(buildIntakeInput('  ', []).success).toBe(false);
  });

  it('enforces the limits', () => {
    expect(buildIntakeInput('x'.repeat(50_001), []).success).toBe(false);
    expect(buildIntakeInput('', Array(21).fill(ID)).success).toBe(false);
  });
});

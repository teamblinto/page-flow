import { describe, expect, it } from 'vitest';
import { emptyForm } from './brief-form';
import {
  REVIEW_STEP,
  STEPS,
  colorSwatches,
  firstStepWithIssues,
  friendlyMessage,
  replaceStepIssues,
  stepHasData,
  stepOfPath,
  validateStep,
} from './brief-steps';

const step = (id: string) => STEPS.findIndex((s) => s.id === id);
const valid = () => ({ ...emptyForm(), businessName: 'Acme', summary: 'Anvils.', goal: 'Sell' });

describe('stepOfPath', () => {
  it('maps schema paths, including nested and renamed ones, to their step', () => {
    expect(stepOfPath('goal')).toBe(step('basics'));
    expect(stepOfPath('primaryCta.href')).toBe(step('cta'));
    expect(stepOfPath('offerings.2.name')).toBe(step('content'));
    expect(stepOfPath('faqs.0.answer')).toBe(step('proof'));
    expect(stepOfPath('brand.colors.1')).toBe(step('brand'));
    expect(stepOfPath('openQuestions')).toBe(step('details'));
  });

  it('does not match on a shared prefix and leaves unowned paths unmapped', () => {
    expect(stepOfPath('goalX')).toBe(-1);
    expect(stepOfPath('assetIds.0')).toBe(-1);
    expect(stepOfPath('')).toBe(-1);
  });
});

describe('validateStep', () => {
  it('reports only the current step’s issues', () => {
    const form = { ...emptyForm(), ctaLabel: 'Go', ctaHref: 'not a url', colors: 'red' };
    expect(validateStep(form, step('basics')).map((i) => i.path)).toEqual(
      expect.arrayContaining(['businessName', 'summary', 'goal']),
    );
    expect(validateStep(form, step('cta')).map((i) => i.path)).toEqual(['primaryCta.href']);
    expect(validateStep(form, step('brand')).map((i) => i.path)).toEqual(['brand.colors.0']);
    expect(validateStep(form, step('audience'))).toEqual([]);
  });

  it('passes a valid brief', () => {
    for (let n = 0; n < STEPS.length; n++) expect(validateStep(valid(), n)).toEqual([]);
  });
});

describe('issue helpers', () => {
  it('finds the first step with issues; unowned issues go to Review', () => {
    expect(firstStepWithIssues([])).toBe(-1);
    expect(
      firstStepWithIssues([
        { path: 'faqs.0.question', message: 'x' },
        { path: 'tone', message: 'x' },
      ]),
    ).toBe(step('audience'));
    expect(firstStepWithIssues([{ path: 'assetIds.0', message: 'x' }])).toBe(REVIEW_STEP);
  });

  it('replaces one step’s issues and keeps the rest', () => {
    const issues = [
      { path: 'goal', message: 'a' },
      { path: 'tone', message: 'b' },
    ];
    expect(replaceStepIssues(issues, step('basics'), [])).toEqual([issues[1]]);
  });
});

describe('stepHasData / colorSwatches', () => {
  it('detects filled text and list fields', () => {
    expect(stepHasData(emptyForm(), step('content'))).toBe(false);
    expect(stepHasData({ ...emptyForm(), keyMessages: '  ' }, step('content'))).toBe(false);
    expect(
      stepHasData({ ...emptyForm(), faqs: [{ question: '', answer: '' }] }, step('proof')),
    ).toBe(true);
    expect(stepHasData(valid(), step('review'))).toBe(false);
  });

  it('keeps only valid #rrggbb lines', () => {
    expect(colorSwatches('#112233\n red \n #AABBCC \n#123')).toEqual(['#112233', '#AABBCC']);
  });
});

describe('friendlyMessage', () => {
  it('humanises schema messages and passes others through', () => {
    expect(friendlyMessage('Too small: expected string to have >=1 characters')).toBe(
      'This is required.',
    );
    expect(friendlyMessage('Too big: expected string to have <=200 characters')).toBe(
      'Keep this to 200 characters or fewer.',
    );
    expect(friendlyMessage('Invalid string: must match pattern /^#/')).toBe('Check the format.');
    expect(friendlyMessage('Save failed: network error.')).toBe('Save failed: network error.');
  });
});

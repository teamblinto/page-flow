import { APICallError } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PAGE_BRIEF_SCHEMA_VERSION,
  pageBriefSchema,
  pageSpecSchema,
  runEventSchema,
  type Catalog,
  type RunEvent,
} from '@page-flow/shared';
import { validateProps } from '../kit/catalog.js';
import { contrastRatio } from './contrast.js';
import { MAX_SECTIONS, planSpec } from './plan.js';

vi.mock('../env.js', () => ({ env: {} }));

const SECRET = 'CLIENT-SECRET-91bd';

const obj = (props: Record<string, unknown>, required: string[]) => ({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: props,
  required,
  additionalProperties: false,
});
const catalog: Catalog = {
  kitVersion: '1.0.0',
  components: [
    {
      name: 'Hero',
      whenToUse: 'Top of the page.',
      propsSchema: obj(
        { headline: { type: 'string', maxLength: 80 }, ctaLabel: { type: 'string' } },
        ['headline'],
      ),
      exampleProps: { headline: 'Spring sale' },
    },
    {
      name: 'Features',
      whenToUse: 'A list of benefits.',
      propsSchema: obj({ items: { type: 'array', minItems: 1, items: { type: 'string' } } }, [
        'items',
      ]),
      exampleProps: { items: ['Fast'] },
    },
    {
      name: 'Cta',
      whenToUse: 'Closing call to action.',
      propsSchema: obj({ label: { type: 'string' } }, ['label']),
      exampleProps: { label: 'Buy' },
    },
  ],
};
const kit = { color: { primary: '#0a84ff', text: '#111', background: '#ffffff' } };

/** The golden brief. */
const brief = pageBriefSchema.parse({
  schemaVersion: PAGE_BRIEF_SCHEMA_VERSION,
  businessName: 'Acme Anvils',
  summary: `Hand-forged anvils for hobby smiths. ${SECRET}`,
  goal: 'Book a forge tour',
  primaryCta: { label: 'Book a tour', href: 'https://acme.example/tour' },
  keyMessages: ['Forged in one piece', 'Lifetime warranty'],
  brand: { colors: ['#FFFF00', '#222222'], fonts: [] },
});

const answer = (obj: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(obj) }],
  finishReason: { unified: 'stop' as const, raw: undefined },
  usage: {
    inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 20, text: 20, reasoning: undefined },
  },
  warnings: [],
});

const outline = {
  sections: ['Hero', 'Features', 'Cta'],
  theme: [
    { token: 'primary', color: '#ffff00' },
    { token: 'text', color: '#222222' },
  ],
};
const hero = { headline: 'Hand-forged anvils', ctaLabel: 'Book a tour' };
const features = { items: ['Forged in one piece', 'Lifetime warranty'] };
const cta = { label: 'Book a tour' };

describe('planSpec', () => {
  let events: RunEvent[];
  const log = { warn: vi.fn() };
  const onUsage = vi.fn(async () => ({ tokens: 30, cost: 0.001 }));

  function plan(...results: ReturnType<typeof answer>[]) {
    const model = new MockLanguageModelV4({ doGenerate: results });
    const done = planSpec({
      model,
      catalog,
      kit,
      brief,
      emit: async (e) => {
        events.push(runEventSchema.parse(e));
      },
      log,
      signal: new AbortController().signal,
      budget: { maxTokens: 100_000, maxCost: 1 },
      onUsage,
    });
    return { model, done };
  }

  beforeEach(() => {
    events = [];
    vi.clearAllMocks();
  });

  it('turns the golden brief into a spec whose every section passes validateProps', async () => {
    const { model, done } = plan(answer(outline), answer(hero), answer(features), answer(cta));
    const spec = pageSpecSchema.parse(await done);

    expect(spec.sections.map((s) => s.component)).toEqual(['Hero', 'Features', 'Cta']);
    for (const s of spec.sections)
      expect(validateProps(catalog, s.component, s.props)).toEqual({ ok: true });
    // 1 outline call + 1 per section, each recorded.
    expect(model.doGenerateCalls).toHaveLength(4);
    expect(onUsage).toHaveBeenCalledTimes(4);
    // Brand colours land only in theme tokens; yellow fails 3:1 on white and is adjusted.
    expect(spec.theme.color!.text).toEqual({ value: '#222222' });
    expect(spec.theme.color!.primary!.original).toBe('#ffff00');
    expect(contrastRatio(spec.theme.color!.primary!.value, '#ffffff')).toBeGreaterThanOrEqual(3);
    expect(events.filter((e) => e.type === 'contrast_adjusted')).toHaveLength(1);
    // Each section call carries only its component's schema and example.
    const sectionCall = model.doGenerateCalls[1]!;
    expect(sectionCall.responseFormat).toMatchObject({
      type: 'json',
      schema: catalog.components[0]!.propsSchema,
    });
    expect(JSON.stringify(sectionCall.prompt)).toContain('Spring sale');
    expect(JSON.stringify(sectionCall.prompt)).not.toContain('A list of benefits');
    // Brief content never reaches run events.
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it('rejects an unknown component name and repairs it once with the error', async () => {
    const { model, done } = plan(
      answer({ ...outline, sections: ['Hero', 'Pricing'] }),
      answer({ ...outline, sections: ['Hero'] }),
      answer(hero),
    );
    const spec = await done;

    expect(spec.sections).toHaveLength(1);
    expect(model.doGenerateCalls).toHaveLength(3);
    expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).toContain(
      'unknown component \\"Pricing\\"',
    );
    expect(events).toContainEqual({
      type: 'check_result',
      ok: false,
      errors: [expect.stringMatching(/^outline, attempt 1 of 2/), 'sections.1: unknown component'],
    });
  });

  it('fails when the unknown component comes back after the repair', async () => {
    const bad = answer({ ...outline, sections: ['Pricing'] });
    const { model, done } = plan(bad, bad);
    await expect(done).rejects.toThrow(/outline still did not validate/);
    expect(model.doGenerateCalls).toHaveLength(2);
  });

  it('validates each section and retries a failing one with its errors', async () => {
    const { model, done } = plan(
      answer(outline),
      answer({ headline: 'x'.repeat(81) }),
      answer(hero),
      answer({ items: [] }),
      answer(features),
      answer(cta),
    );
    const spec = await done;

    expect(spec.sections.map((s) => s.props)).toEqual([hero, features, cta]);
    // 1 + 3 sections + 2 retries.
    expect(model.doGenerateCalls).toHaveLength(6);
    expect(JSON.stringify(model.doGenerateCalls[2]!.prompt)).toMatch(/headline/);
    expect(events.filter((e) => e.type === 'check_result' && !e.ok)).toEqual([
      {
        type: 'check_result',
        ok: false,
        errors: [expect.stringMatching(/^section 1 \(Hero\)/), 'headline: invalid'],
      },
      {
        type: 'check_result',
        ok: false,
        errors: [expect.stringMatching(/^section 2 \(Features\)/), 'items: invalid'],
      },
    ]);
  });

  it('fails a section that is still invalid after one retry', async () => {
    const { model, done } = plan(answer(outline), answer({}), answer({ nope: 1 }));
    await expect(done).rejects.toThrow(/section 1 \(Hero\) still did not validate/);
    expect(model.doGenerateCalls).toHaveLength(3);
  });

  it('rejects theme tokens outside the kit and colours outside the brand', async () => {
    const { model, done } = plan(
      answer({ ...outline, theme: [{ token: 'background', color: '#123456' }] }),
      answer(outline),
      answer(hero),
      answer(features),
      answer(cta),
    );
    await done;
    expect(model.doGenerateCalls).toHaveLength(5);
    expect(events[0]).toMatchObject({
      ok: false,
      errors: [expect.any(String), 'theme.0.token: invalid', 'theme.0.color: invalid'],
    });
  });

  it('caps sections so the outline, every section and all repairs fit in 12 calls', () => {
    expect(1 + MAX_SECTIONS + 3).toBe(12);
  });

  it('records a failed call with zero usage and keeps the prompt out of the log', async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new APICallError({
          message: `overloaded ${SECRET}`,
          url: 'https://api.example',
          requestBodyValues: { prompt: SECRET },
          statusCode: 529,
          isRetryable: false,
        });
      },
    });
    const done = planSpec({
      model,
      catalog,
      kit,
      brief,
      emit: async () => {},
      log,
      signal: new AbortController().signal,
      budget: { maxTokens: 100_000, maxCost: 1 },
      onUsage,
    });
    await expect(done).rejects.toThrow('model call failed (529)');
    expect(onUsage).toHaveBeenCalledTimes(1);
    const [usage] = onUsage.mock.calls[0] as unknown as [{ inputTokens?: number }];
    expect(usage.inputTokens ?? 0).toBe(0);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(SECRET);
  });

  it('stops before a call once the budget is spent', async () => {
    onUsage.mockResolvedValue({ tokens: 200_000, cost: 0 });
    const { model, done } = plan(answer(outline), answer(hero));
    await expect(done).rejects.toThrow(/budget exceeded/);
    expect(model.doGenerateCalls).toHaveLength(1);
  });
});

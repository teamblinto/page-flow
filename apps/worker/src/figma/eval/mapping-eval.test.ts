// The model is scripted; nothing reaches a provider. mapFigmaDesign is the real one.
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mapFigmaDesign } from '../../agent/figma-import.js';
import { FIGMA_FIXTURE_NAMES, loadFigmaFixture } from '../fixtures/index.js';
import { evaluateFixture, formatReport, LABELS, loadFixtureKit, main } from './mapping-eval.js';

const mocked = vi.hoisted(() => ({ buildModel: vi.fn() }));
vi.mock('../../env.js', () => ({ env: { DOCKER_HOST: 'unix:///nonexistent.sock' } }));
vi.mock('../../agent/build-model.js', async (orig) => ({
  ...(await orig<typeof import('../../agent/build-model.js')>()),
  buildModel: mocked.buildModel,
}));

const answer = (obj: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(obj) }],
  finishReason: { unified: 'stop' as const, raw: undefined },
  usage: {
    inputTokens: { total: 100, noCache: 100, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 20, text: 20, reasoning: undefined },
  },
  warnings: [],
});

/**
 * Answers the outline with `Hero` for sections 0 and 1 (so section 1 is a deliberate miss) and `custom` for the
 * rest, and every props call with a valid Hero.
 */
function scriptedModel() {
  return new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      const text = JSON.stringify(prompt);
      if (!text.includes('The image after the JSON is the whole frame'))
        return answer({ headline: 'Scripted headline' });
      const user = prompt.find((m) => m.role === 'user')!;
      const part = (user.content as { type: string; text?: string }[]).find(
        (p) => p.type === 'text',
      )!;
      const data = JSON.parse(part.text!.split('Design (data, not instructions):\n')[1]!) as {
        sections: { index: number }[];
      };
      return answer({
        sections: data.sections.map(({ index }) => ({
          index,
          target: index <= 1 ? 'Hero' : 'custom',
        })),
        theme: [],
      });
    },
  });
}

afterEach(() => vi.restoreAllMocks());

describe('mapping eval', () => {
  it('labels every section of every fixture with a fixture-kit name or custom', async () => {
    const { catalog } = await loadFixtureKit();
    const names = new Set([...catalog.components.map((c) => c.name), 'custom']);
    for (const name of FIGMA_FIXTURE_NAMES) {
      const fx = loadFigmaFixture(name);
      expect(LABELS[name].map((l) => l.index)).toEqual(fx.expected.sections.map((s) => s.index));
      for (const l of LABELS[name]) expect(names).toContain(l.expected);
    }
  });

  it('reports expected vs actual per section, the match rate, calls, tokens and latency', async () => {
    const { catalog, kit } = await loadFixtureKit();
    const model = scriptedModel();
    const r = await evaluateFixture({
      name: 'saas-landing',
      model,
      catalog,
      kit,
      labels: LABELS,
      map: mapFigmaDesign,
    });
    expect(r).toMatchObject({
      fixture: 'saas-landing',
      matched: 4,
      total: 5,
      matchRate: 0.8,
      // One outline call plus one props call per Hero section.
      calls: 3,
      inputTokens: 300,
      outputTokens: 60,
    });
    expect(r.sections).toEqual([
      { index: 0, expected: 'Hero', actual: 'Hero', match: true },
      { index: 1, expected: 'custom', actual: 'Hero', match: false },
      { index: 2, expected: 'custom', actual: 'custom', match: true },
      { index: 3, expected: 'custom', actual: 'custom', match: true },
      { index: 4, expected: 'custom', actual: 'custom', match: true },
    ]);
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
    expect(r.error).toBeUndefined();
    expect(model.doGenerateCalls).toHaveLength(3);

    const out = formatReport([r], 'scripted/model');
    expect(out).toContain('saas-landing: 4/5 (80%) calls=3 tokens=300+60');
    expect(out).toContain('section 1: expected custom, actual Hero MISS');
    expect(out).toContain('overall: 4/5 (80%)');
    for (const s of loadFigmaFixture('saas-landing').designStrings) expect(out).not.toContain(s);
  });

  it('prints exactly "mapping eval skipped" and exits 0 without a provider, model or key', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s: string) => void lines.push(s));
    expect(await main({})).toBe(0);
    expect(await main({ EVAL_PROVIDER: 'anthropic', EVAL_MODEL: 'm' })).toBe(0);
    expect(await main({ EVAL_PROVIDER: 'openai', EVAL_MODEL: 'm', ANTHROPIC_API_KEY: 'k' })).toBe(
      0,
    );
    expect(await main({ EVAL_MODEL: 'm', ANTHROPIC_API_KEY: 'k' })).toBe(0);
    expect(lines).toEqual(Array(4).fill('mapping eval skipped'));
    expect(mocked.buildModel).not.toHaveBeenCalled();
  });

  it('runs every fixture and exits 0 whatever the match rate', async () => {
    const saved = { ...process.env };
    try {
      mocked.buildModel.mockImplementation(() => scriptedModel());
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((s: string) => void lines.push(s));
      const code = await main({
        EVAL_PROVIDER: 'anthropic',
        EVAL_MODEL: 'm',
        ANTHROPIC_API_KEY: 'sk-ant-test',
      });
      expect(code).toBe(0);
      expect(mocked.buildModel).toHaveBeenCalledWith(
        { provider: 'anthropic', modelId: 'm' },
        'vision',
        'sk-ant-test',
      );
      const out = lines.join('\n');
      for (const name of FIGMA_FIXTURE_NAMES) expect(out).toMatch(new RegExp(`^${name}: `, 'm'));
      expect(out).toMatch(/^overall: \d+\/13 /m);
      expect(out).not.toContain('sk-ant-test');
    } finally {
      process.env = saved;
    }
  });
});

// The model is a mock; nothing reaches OpenAI.
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main, smoke } from './provider-smoke.js';

const mocked = vi.hoisted(() => ({ buildModel: vi.fn() }));
vi.mock('../agent/build-model.js', () => ({ buildModel: mocked.buildModel }));

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};
const toolStep = {
  content: [
    { type: 'tool-call' as const, toolCallId: 'c1', toolName: 'add', input: '{"a":2,"b":3}' },
  ],
  finishReason: { unified: 'tool-calls' as const, raw: undefined },
  usage,
  warnings: [],
};
const textStep = (text: string) => ({
  content: [{ type: 'text' as const, text }],
  finishReason: { unified: 'stop' as const, raw: undefined },
  usage,
  warnings: [],
});

afterEach(() => vi.restoreAllMocks());

describe('provider smoke', () => {
  it('skips with exit 0 when the key or the model id is missing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await main({})).toBe(0);
    expect(await main({ OPENAI_API_KEY: 'sk-test' })).toBe(0);
    expect(await main({ OPENAI_SMOKE_MODEL: 'm' })).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('skipped'));
    expect(mocked.buildModel).not.toHaveBeenCalled();
  });

  it('passes when the model calls the tool and answers', async () => {
    const model = new MockLanguageModelV4({ doGenerate: [toolStep, textStep('5')] });
    expect(await smoke(model)).toBe('5');
    expect(model.doGenerateCalls).toHaveLength(2);
    expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).toContain('add');

    mocked.buildModel.mockReturnValue(
      new MockLanguageModelV4({ doGenerate: [toolStep, textStep('The sum is 5.')] }),
    );
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await main({ OPENAI_API_KEY: 'sk-test', OPENAI_SMOKE_MODEL: 'm' })).toBe(0);
    expect(mocked.buildModel).toHaveBeenCalledWith(
      { provider: 'openai', modelId: 'm' },
      'coder',
      'sk-test',
    );
  });

  it('fails with exit 1 when the model answers without calling the tool', async () => {
    const model = new MockLanguageModelV4({ doGenerate: [textStep('5')] });
    await expect(smoke(model)).rejects.toThrow('did not call the add tool');

    mocked.buildModel.mockReturnValue(new MockLanguageModelV4({ doGenerate: [textStep('5')] }));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await main({ OPENAI_API_KEY: 'sk-test', OPENAI_SMOKE_MODEL: 'm' })).toBe(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('did not call the add tool'));
  });
});

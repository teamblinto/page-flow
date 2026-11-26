// The registry test runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
// Provider HTTP is stubbed through fetch; nothing reaches a real provider.
import { randomUUID } from 'node:crypto';
import { generateText } from 'ai';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aiModels, createDb, modelRoles } from '@page-flow/db';
import { buildModel, resolveModel } from './models.js';

const fakeEnv = vi.hoisted(() => ({}) as { ANTHROPIC_API_KEY?: string; OPENAI_API_KEY?: string });
vi.mock('../env.js', () => ({ env: fakeEnv }));

const OPENAI_KEY = 'sk-test-OPENAI-9f3a';

beforeEach(() => {
  fakeEnv.ANTHROPIC_API_KEY = 'sk-ant-test';
  fakeEnv.OPENAI_API_KEY = OPENAI_KEY;
});
afterEach(() => vi.unstubAllGlobals());

describe('buildModel', () => {
  it('builds an Anthropic model and an OpenAI Responses model', () => {
    const a = buildModel({ provider: 'anthropic', modelId: 'claude-x' }, 'coder');
    const o = buildModel({ provider: 'openai', modelId: 'gpt-x' }, 'coder');
    expect(a).toMatchObject({ provider: 'anthropic.messages', modelId: 'claude-x' });
    expect(o).toMatchObject({ provider: 'openai.responses', modelId: 'gpt-x' });
  });

  it('fails only when the missing key is actually needed', () => {
    delete fakeEnv.OPENAI_API_KEY;
    expect(() => buildModel({ provider: 'anthropic', modelId: 'c' }, 'coder')).not.toThrow();
    expect(() => buildModel({ provider: 'openai', modelId: 'g' }, 'coder')).toThrow(
      'OPENAI_API_KEY is not set',
    );
  });

  it('refuses unknown providers and DeepSeek for vision', () => {
    expect(() => buildModel({ provider: 'acme', modelId: 'm' }, 'coder')).toThrow(
      'unknown provider: acme',
    );
    expect(() => buildModel({ provider: 'deepseek', modelId: 'd' }, 'vision')).toThrow(
      'cannot serve the vision role',
    );
  });

  // D25: OpenAI keeps Responses API data by default; every call this worker makes opts out.
  it('sends store: false on every OpenAI Responses call', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: 'stop', type: 'invalid_request' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetch);
    const model = buildModel({ provider: 'openai', modelId: 'gpt-x' }, 'coder');
    await generateText({ model, prompt: 'hi', maxRetries: 0 }).catch(() => undefined);
    // A caller's own provider options do not drop it.
    await generateText({
      model,
      prompt: 'hi',
      maxRetries: 0,
      providerOptions: { openai: { parallelToolCalls: false } },
    }).catch(() => undefined);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of fetch.mock.calls as unknown as [string, RequestInit][]) {
      expect(JSON.parse(String(init.body))).toMatchObject({ model: 'gpt-x', store: false });
    }
  });

  it('retries the same provider and model and keeps the key out of the error', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: 'busy', type: 'server_error' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after-ms': '1' },
        }),
    );
    vi.stubGlobal('fetch', fetch);
    const model = buildModel({ provider: 'openai', modelId: 'gpt-x' }, 'coder');
    const err = await generateText({ model, prompt: 'hi', maxRetries: 2 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const [url, init] of fetch.mock.calls as unknown as [string, RequestInit][]) {
      expect(url).toBe('https://api.openai.com/v1/responses');
      expect(JSON.parse(String(init.body))).toMatchObject({ model: 'gpt-x' });
    }
    expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain(OPENAI_KEY);
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('resolveModel', () => {
  const { db, pool } = createDb(url ?? '');
  const ids: string[] = [];

  async function addModel(provider: string, enabled = true) {
    const [m] = await db
      .insert(aiModels)
      .values({
        provider,
        modelId: `m-${randomUUID().slice(0, 8)}`,
        inputPricePerMtok: '1',
        outputPricePerMtok: '1',
        enabled,
      })
      .returning();
    ids.push(m!.id);
    return m!;
  }
  async function mapRole(aiModelId: string) {
    await db
      .insert(modelRoles)
      .values({ role: 'coder', aiModelId })
      .onConflictDoUpdate({ target: modelRoles.role, set: { aiModelId } });
  }

  afterAll(async () => {
    await db.delete(modelRoles).where(eq(modelRoles.role, 'coder'));
    await db.delete(aiModels).where(inArray(aiModels.id, ids));
    await pool.end();
  });

  it('switches the coder role to OpenAI through the registry alone', async () => {
    const claude = await addModel('anthropic');
    const gpt = await addModel('openai');
    await mapRole(claude.id);
    expect((await resolveModel(db, 'coder')).model).toMatchObject({
      provider: 'anthropic.messages',
    });
    await mapRole(gpt.id);
    const r = await resolveModel(db, 'coder');
    expect(r.record.id).toBe(gpt.id);
    expect(r.model).toMatchObject({ provider: 'openai.responses', modelId: gpt.modelId });
  });

  it('resolves a chosen model by id and refuses disabled or missing ones', async () => {
    const gpt = await addModel('openai');
    const off = await addModel('openai', false);
    expect((await resolveModel(db, 'coder', gpt.id)).record.id).toBe(gpt.id);
    await expect(resolveModel(db, 'coder', off.id)).rejects.toThrow('is not enabled');
    await expect(resolveModel(db, 'coder', randomUUID())).rejects.toThrow('does not exist');
  });
});

// The registry test runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
// Provider HTTP is stubbed through fetch; nothing reaches a real provider.
import { randomBytes, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { generateText } from 'ai';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aiModels, createDb, modelRoles, setProviderKey, user } from '@page-flow/db';
import {
  encryptProviderKey,
  PROVIDER_KEY_VERSION,
  type EncryptedProviderKey,
  type RunEvent,
} from '@page-flow/shared';
import { buildModel, resolveModel, resolveProviderKey, type KeyDeps } from './models.js';

const SECRET = randomBytes(32);
const fakeEnv = vi.hoisted(
  () =>
    ({}) as { ANTHROPIC_API_KEY?: string; OPENAI_API_KEY?: string; PROVIDER_KEY_SECRET?: Buffer },
);
vi.mock('../env.js', () => ({ env: fakeEnv }));

const OPENAI_KEY = 'sk-test-OPENAI-9f3a';
const SERVER_ANTHROPIC = 'sk-ant-SERVER-KEY-0000';
/** A user's key; the leak tests fail if this string shows up anywhere it must not. */
const USER_KEY = 'sk-ant-api03-USER-PLAINTEXT-SENTINEL-7c1e';

beforeEach(() => {
  fakeEnv.ANTHROPIC_API_KEY = SERVER_ANTHROPIC;
  fakeEnv.OPENAI_API_KEY = OPENAI_KEY;
  fakeEnv.PROVIDER_KEY_SECRET = SECRET;
});
afterEach(() => vi.unstubAllGlobals());

/** Everything an error can carry into a log line or a run event: own props, cause chain, inspect output. */
const dump = (err: unknown) =>
  `${inspect(err, { depth: 10, showHidden: true })}\n${JSON.stringify(err, Object.getOwnPropertyNames(err ?? {}))}`;

/** A provider that refuses the key and echoes the headers it got, as some providers echo the key. */
const echoingProvider = () =>
  vi.fn(async (_url: string, init: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    return new Response(
      JSON.stringify({
        type: 'error',
        error: { type: 'authentication_error', message: `invalid key: ${JSON.stringify(headers)}` },
      }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    );
  });

describe('buildModel', () => {
  it('builds an Anthropic model and an OpenAI Responses model from the key it is given', () => {
    const a = buildModel({ provider: 'anthropic', modelId: 'claude-x' }, 'coder', 'k-a');
    const o = buildModel({ provider: 'openai', modelId: 'gpt-x' }, 'coder', 'k-o');
    expect(a).toMatchObject({ provider: 'anthropic.messages', modelId: 'claude-x' });
    expect(o).toMatchObject({ provider: 'openai.responses', modelId: 'gpt-x' });
  });

  it('never reads the env: an empty key is refused even when the env has one', () => {
    expect(() => buildModel({ provider: 'openai', modelId: 'g' }, 'coder', '')).toThrow(
      'no API key given for openai',
    );
  });

  it('refuses unknown providers and DeepSeek for vision', () => {
    expect(() => buildModel({ provider: 'acme', modelId: 'm' }, 'coder', 'k')).toThrow(
      'unknown provider: acme',
    );
    expect(() => buildModel({ provider: 'deepseek', modelId: 'd' }, 'vision', 'k')).toThrow(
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
    const model = buildModel({ provider: 'openai', modelId: 'gpt-x' }, 'coder', OPENAI_KEY);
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
    const model = buildModel({ provider: 'openai', modelId: 'gpt-x' }, 'coder', OPENAI_KEY);
    const err = await generateText({ model, prompt: 'hi', maxRetries: 2 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const [url, init] of fetch.mock.calls as unknown as [string, RequestInit][]) {
      expect(url).toBe('https://api.openai.com/v1/responses');
      expect(JSON.parse(String(init.body))).toMatchObject({ model: 'gpt-x' });
    }
    expect(dump(err)).not.toContain(OPENAI_KEY);
  });

  it.each(['anthropic', 'openai'])(
    '%s: a key the provider echoes back is redacted from the error',
    async (provider) => {
      const fetch = echoingProvider();
      vi.stubGlobal('fetch', fetch);
      const model = buildModel({ provider, modelId: 'm' }, 'coder', USER_KEY);
      const err = await generateText({ model, prompt: 'hi', maxRetries: 0 }).catch(
        (e: unknown) => e,
      );
      // The stub really saw the key in a header (so the check below means something) ...
      expect(JSON.stringify(fetch.mock.calls[0]![1].headers)).toContain(USER_KEY);
      // ... but never in the prompt it was sent, and the error the SDK raised holds only the redaction.
      expect(String(fetch.mock.calls[0]![1].body)).not.toContain(USER_KEY);
      expect(dump(err)).toContain('[redacted]');
      expect(dump(err)).not.toContain(USER_KEY);
    },
  );
});

describe('resolveProviderKey: user key, then server key, then error', () => {
  const ring = { [PROVIDER_KEY_VERSION]: SECRET };
  const encrypted = (userId: string, provider = 'anthropic') => ({
    userId,
    provider,
    ...encryptProviderKey({ plaintext: USER_KEY, userId, provider, secret: SECRET }),
  });
  const deps = (o: Partial<KeyDeps> = {}): KeyDeps => ({
    readUserKey: vi.fn(async () => null),
    serverKey: () => SERVER_ANTHROPIC,
    ring,
    ...o,
  });

  it('uses the user key when the run creator saved one', async () => {
    const d = deps({ readUserKey: vi.fn(async (u: string) => encrypted(u)) });
    expect(await resolveProviderKey('anthropic', 'u1', d)).toEqual({
      apiKey: USER_KEY,
      source: 'user',
    });
    expect(d.readUserKey).toHaveBeenCalledWith('u1', 'anthropic');
  });

  it('falls back to the server key when the user has none', async () => {
    expect(await resolveProviderKey('anthropic', 'u1', deps())).toEqual({
      apiKey: SERVER_ANTHROPIC,
      source: 'server',
    });
  });

  it('uses the server key for a run with no creator', async () => {
    const d = deps();
    expect((await resolveProviderKey('anthropic', null, d)).source).toBe('server');
    expect(d.readUserKey).not.toHaveBeenCalled();
  });

  it('fails with a clear message when neither exists', async () => {
    await expect(
      resolveProviderKey('openai', 'u1', deps({ serverKey: () => undefined })),
    ).rejects.toThrow(
      'No openai API key is available. Add your own in Settings → API keys, or ask an admin to set OPENAI_API_KEY on the worker.',
    );
  });

  it('fails, and does not spend the server key, when the saved key cannot be decrypted', async () => {
    const tampered = (u: string): EncryptedProviderKey & { userId: string; provider: string } => {
      const e = encrypted(u);
      return { ...e, authTag: Buffer.alloc(16).toString('base64') };
    };
    const err = await resolveProviderKey(
      'anthropic',
      'u1',
      deps({ readUserKey: async (u) => tampered(u) }),
    ).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      'Your saved anthropic API key could not be read. Save it again in Settings → API keys.',
    );
    expect(dump(err)).not.toContain(SERVER_ANTHROPIC);
  });

  it('reads and decrypts again on every call (no cache across runs)', async () => {
    const d = deps({ readUserKey: vi.fn(async (u: string) => encrypted(u)) });
    await resolveProviderKey('anthropic', 'u1', d);
    await resolveProviderKey('anthropic', 'u1', d);
    expect(d.readUserKey).toHaveBeenCalledTimes(2);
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
    expect((await resolveModel(db, 'coder', { userId: null })).model).toMatchObject({
      provider: 'anthropic.messages',
    });
    await mapRole(gpt.id);
    const r = await resolveModel(db, 'coder', { userId: null });
    expect(r.record.id).toBe(gpt.id);
    expect(r.model).toMatchObject({ provider: 'openai.responses', modelId: gpt.modelId });
  });

  it('resolves a chosen model by id and refuses disabled or missing ones', async () => {
    const gpt = await addModel('openai');
    const off = await addModel('openai', false);
    expect((await resolveModel(db, 'coder', { userId: null, aiModelId: gpt.id })).record.id).toBe(
      gpt.id,
    );
    await expect(resolveModel(db, 'coder', { userId: null, aiModelId: off.id })).rejects.toThrow(
      'is not enabled',
    );
    await expect(
      resolveModel(db, 'coder', { userId: null, aiModelId: randomUUID() }),
    ).rejects.toThrow('does not exist');
  });

  it('uses the run creator’s saved key, records only its source, and never leaks it', async () => {
    const claude = await addModel('anthropic');
    await mapRole(claude.id);
    const owner = randomUUID();
    await db.insert(user).values({ id: owner, name: 'U', email: `${owner}@example.com` });
    try {
      await setProviderKey(db, {
        userId: owner,
        provider: 'anthropic',
        encrypted: encryptProviderKey({
          plaintext: USER_KEY,
          userId: owner,
          provider: 'anthropic',
          secret: SECRET,
        }),
        last4: USER_KEY.slice(-4),
      });
      const events: RunEvent[] = [];
      const emit = async (e: RunEvent) => void events.push(e);

      const mine = await resolveModel(db, 'coder', { userId: owner, emit });
      expect(mine.keySource).toBe('user');
      expect(events).toEqual([{ type: 'key_source', provider: 'anthropic', source: 'user' }]);

      const fetch = echoingProvider();
      vi.stubGlobal('fetch', fetch);
      const err = await generateText({ model: mine.model, prompt: 'hi', maxRetries: 0 }).catch(
        (e: unknown) => e,
      );
      expect(new Headers(fetch.mock.calls[0]![1].headers).get('x-api-key')).toBe(USER_KEY);
      // What a failed run would log and store as its error event, plus every event it emitted.
      expect(`${dump(err)}\n${JSON.stringify(events)}`).not.toContain(USER_KEY);

      // Another user with no saved key gets the server key.
      const theirs = await resolveModel(db, 'coder', { userId: randomUUID(), emit });
      expect(theirs.keySource).toBe('server');
      expect(events.at(-1)).toEqual({
        type: 'key_source',
        provider: 'anthropic',
        source: 'server',
      });
    } finally {
      await db.delete(user).where(eq(user.id, owner));
    }
  });
});

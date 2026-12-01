// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database. Provider checks are
// stubbed through fetch; nothing reaches a real provider.
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, createDb, user, userProviderKeys } from '@page-flow/db';
import { decryptProviderKey, PROVIDER_KEY_VERSION } from '@page-flow/shared';

const session = vi.hoisted(() => ({ userId: '' }));
const holder = vi.hoisted(() => ({ db: undefined as unknown }));
// The root vitest config has no `@/` alias for mocks; map the route's imports to the real modules.
vi.mock('@/lib/api', () => import('../../../../../lib/api'));
vi.mock('@/lib/env', () => import('../../../../../lib/env'));
vi.mock('@/lib/provider-keys', () => import('../../../../../lib/provider-keys'));
vi.mock('@/lib/db', () => ({ getDb: () => holder.db }));
vi.mock('../../../../../lib/db', () => ({ getDb: () => holder.db }));
vi.mock('../../../../../lib/auth', () => ({
  getSession: async () => (session.userId ? { user: { id: session.userId } } : null),
}));

const { DELETE, GET, PUT } = await import('./route');

const SECRET_B64 = Buffer.alloc(32, 7).toString('base64');
const testEnv = {
  DATABASE_URL: 'postgres://localhost/test',
  APP_URL: 'http://localhost:3000',
  ROOT_DOMAIN: 'localhost',
  BETTER_AUTH_SECRET: 'x'.repeat(32),
  GOOGLE_CLIENT_ID: 'id',
  GOOGLE_CLIENT_SECRET: 'secret',
  GOOGLE_WORKSPACE_DOMAIN: 'example.com',
  PREVIEW_TOKEN_SECRET: 'y'.repeat(32),
  PROVIDER_KEY_SECRET: SECRET_B64,
  GITHUB_WEBHOOK_SECRET: 'hook',
  WORKSPACES_DIR: '/tmp/ws',
  ASSETS_DIR: '/tmp/assets',
  LP_KIT_VERSION: '1.4.0',
};

/** The leak tests fail if this string appears anywhere but the outgoing provider check. */
const KEY = 'sk-ant-api03-WEB-PLAINTEXT-SENTINEL-55aa-wxyz';

const call = (
  handler: typeof GET,
  method: string,
  provider: string,
  body?: unknown,
): Promise<Response> =>
  handler(
    new Request(`http://localhost:3000/api/me/provider-keys/${provider}`, {
      method,
      headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve({ provider }) },
  );
const get = (p = 'anthropic') => call(GET, 'GET', p);
const put = (apiKey: unknown, p = 'anthropic') => call(PUT, 'PUT', p, { apiKey });
const del = (p = 'anthropic') => call(DELETE, 'DELETE', p);

/** A provider that answers `status` and echoes the key back in its body. */
const provider = (status: number) =>
  vi.fn(async (_url: string, init: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    return new Response(JSON.stringify({ echoed: headers }), { status });
  });

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('/api/me/provider-keys/:provider', () => {
  const { db, pool } = createDb(url ?? '');
  holder.db = db;
  const alice = randomUUID();
  const bob = randomUUID();
  const as = (id: string) => (session.userId = id);
  const logs = {
    error: vi.spyOn(console, 'error').mockImplementation(() => {}),
    warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
    log: vi.spyOn(console, 'log').mockImplementation(() => {}),
    info: vi.spyOn(console, 'info').mockImplementation(() => {}),
  };
  const everythingLogged = () =>
    inspect(
      Object.values(logs).map((s) => s.mock.calls),
      { depth: 10 },
    );
  const auditRows = (actor: string) =>
    db
      .select({ action: auditLog.action, data: auditLog.data })
      .from(auditLog)
      .where(eq(auditLog.actorId, actor));

  beforeAll(async () => {
    for (const [k, v] of Object.entries(testEnv)) vi.stubEnv(k, v);
    await db
      .insert(user)
      .values([alice, bob].map((id) => ({ id, name: 'U', email: `${id}@example.com` })));
  });

  // Alice and Bob each make at most 3 PUTs below, inside the 5-per-minute budget.
  beforeEach(() => as(alice));

  afterEach(() => vi.unstubAllGlobals());

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.delete(user).where(inArray(user.id, [alice, bob]));
    await db.delete(auditLog).where(inArray(auditLog.actorId, [alice, bob]));
    await pool.end();
  });

  it('requires a session', async () => {
    as('');
    for (const res of [await get(), await put(KEY), await del()]) {
      expect(res.status).toBe(401);
    }
  });

  it('404s for an unknown provider', async () => {
    expect((await get('deepseek')).status).toBe(404);
    expect((await put(KEY, 'acme')).status).toBe(404);
  });

  it('does not take the Figma token: that has its own route and check', async () => {
    expect((await get('figma')).status).toBe(404);
    expect((await put(KEY, 'figma')).status).toBe(404);
  });

  it('validates, saves and returns only { provider, last4, updatedAt }; the key never leaks', async () => {
    const fetch = provider(200);
    vi.stubGlobal('fetch', fetch);
    const res = await put(KEY);
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['last4', 'provider', 'updatedAt']);
    expect(body).toMatchObject({ provider: 'anthropic', last4: 'wxyz' });

    // One cheap provider call carried the key, in a header only.
    expect(fetch).toHaveBeenCalledTimes(1);
    const [checkUrl, init] = fetch.mock.calls[0]!;
    expect(checkUrl).toBe('https://api.anthropic.com/v1/models?limit=1');
    expect(new Headers(init.headers).get('x-api-key')).toBe(KEY);

    const [row] = await db
      .select()
      .from(userProviderKeys)
      .where(eq(userProviderKeys.userId, alice));
    // Stored encrypted; the worker's decrypt with the same secret gets it back.
    expect(
      decryptProviderKey(row!, { [PROVIDER_KEY_VERSION]: Buffer.from(SECRET_B64, 'base64') }),
    ).toBe(KEY);

    const getRes = await get();
    const getText = await getRes.text();
    expect(JSON.parse(getText)).toEqual(body);

    const audits = await auditRows(alice);
    const leakSurface = [
      text,
      getText,
      JSON.stringify(row),
      JSON.stringify(audits),
      everythingLogged(),
    ].join('\n');
    expect(leakSurface).not.toContain(KEY);
    expect(leakSurface).not.toContain('SENTINEL');
    expect(audits).toContainEqual({ action: 'provider_key.set', data: { provider: 'anthropic' } });
  });

  it('a rejected key is not saved, is audited by provider name, and never leaks', async () => {
    as(bob);
    vi.stubGlobal('fetch', provider(401));
    const res = await put(KEY, 'openai');
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'key_invalid' });
    expect((await get('openai')).status).toBe(404);
    const audits = await auditRows(bob);
    expect(audits).toEqual([
      { action: 'provider_key.validation_failed', data: { provider: 'openai' } },
    ]);
    expect([text, JSON.stringify(audits), everythingLogged()].join('\n')).not.toContain(KEY);
  });

  it('a provider outage answers 502 and saves nothing', async () => {
    as(bob);
    vi.stubGlobal('fetch', provider(503));
    expect((await put(KEY)).status).toBe(502);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError(`fetch failed for ${KEY}`);
      }),
    );
    expect((await put(KEY)).status).toBe(502);
    expect((await get()).status).toBe(404);
    expect(everythingLogged()).not.toContain(KEY);
  });

  it('a malformed key is refused without echoing it', async () => {
    const fetch = provider(200);
    vi.stubGlobal('fetch', fetch);
    const res = await put('sk-ant has SENTINEL spaces in it');
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain('SENTINEL');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('one user cannot read or delete another user’s key', async () => {
    vi.stubGlobal('fetch', provider(200));
    expect((await put(KEY)).status).toBe(200);

    as(bob);
    expect((await get()).status).toBe(404);
    expect((await del()).status).toBe(404);

    as(alice);
    expect((await get()).status).toBe(200);
    expect((await del()).status).toBe(204);
    expect((await get()).status).toBe(404);
    expect((await del()).status).toBe(404);
    expect(await auditRows(alice)).toContainEqual({
      action: 'provider_key.deleted',
      data: { provider: 'anthropic' },
    });
  });

  it('limits PUT to 5 per minute per user', async () => {
    const fetch = provider(401);
    vi.stubGlobal('fetch', fetch);
    const fresh = randomUUID();
    await db.insert(user).values({ id: fresh, name: 'U', email: `${fresh}@example.com` });
    try {
      as(fresh);
      for (let i = 0; i < 5; i++) expect((await put(KEY)).status).toBe(422);
      const limited = await put(KEY);
      expect(limited.status).toBe(429);
      expect(await limited.json()).toEqual({ error: 'rate_limited' });
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(fetch).toHaveBeenCalledTimes(5);
      // Another user has their own budget.
      as(alice);
      expect((await put(KEY)).status).toBe(422);
    } finally {
      await db.delete(user).where(eq(user.id, fresh));
      await db.delete(auditLog).where(eq(auditLog.actorId, fresh));
    }
  });
});

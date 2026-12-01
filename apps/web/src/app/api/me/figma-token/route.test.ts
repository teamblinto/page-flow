// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database. The Figma check is stubbed
// through fetch; nothing reaches Figma.
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, createDb, user, userProviderKeys } from '@page-flow/db';
import { decryptProviderKey, PROVIDER_KEY_VERSION } from '@page-flow/shared';

const session = vi.hoisted(() => ({ userId: '' }));
const holder = vi.hoisted(() => ({ db: undefined as unknown }));
// The root vitest config has no `@/` alias for mocks; map the route's imports to the real modules.
vi.mock('@/lib/api', () => import('../../../../lib/api'));
vi.mock('@/lib/env', () => import('../../../../lib/env'));
vi.mock('@/lib/provider-keys', () => import('../../../../lib/provider-keys'));
vi.mock('@/lib/db', () => ({ getDb: () => holder.db }));
vi.mock('../../../../lib/db', () => ({ getDb: () => holder.db }));
vi.mock('../../../../lib/auth', () => ({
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

/** The leak tests fail if this string appears anywhere but the outgoing Figma check. */
const TOKEN = 'figd_WEB-PLAINTEXT-SENTINEL-figma-77bb-qrst';

const call = (
  handler: typeof GET,
  method: string,
  body?: unknown,
  origin = 'http://localhost:3000',
): Promise<Response> =>
  handler(
    new Request('http://localhost:3000/api/me/figma-token', {
      method,
      headers: { origin, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );
const get = () => call(GET, 'GET');
const put = (apiKey: unknown) => call(PUT, 'PUT', { apiKey });
const del = () => call(DELETE, 'DELETE');

/** Figma answering `status` and echoing the request headers (the token) in its body. */
const figma = (status: number, extra?: ResponseInit) =>
  vi.fn(async (_url: string, init: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    return new Response(JSON.stringify({ echoed: headers }), { status, ...extra });
  });

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('/api/me/figma-token', () => {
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
  const freshUser = async () => {
    const id = randomUUID();
    await db.insert(user).values({ id, name: 'U', email: `${id}@example.com` });
    extra.push(id);
    return id;
  };
  const extra: string[] = [];

  beforeAll(async () => {
    for (const [k, v] of Object.entries(testEnv)) vi.stubEnv(k, v);
    await db
      .insert(user)
      .values([alice, bob].map((id) => ({ id, name: 'U', email: `${id}@example.com` })));
  });

  // Alice and Bob each make at most 4 PUTs below, inside the 5-per-minute budget.
  beforeEach(() => as(alice));

  afterEach(() => vi.unstubAllGlobals());

  afterAll(async () => {
    vi.unstubAllEnvs();
    const all = [alice, bob, ...extra];
    await db.delete(user).where(inArray(user.id, all));
    await db.delete(auditLog).where(inArray(auditLog.actorId, all));
    await pool.end();
  });

  it('requires a session', async () => {
    as('');
    for (const res of [await get(), await put(TOKEN), await del()]) {
      expect(res.status).toBe(401);
    }
  });

  it('rejects a write from a foreign Origin before anything else', async () => {
    const fetch = figma(200);
    vi.stubGlobal('fetch', fetch);
    for (const res of [
      await call(PUT, 'PUT', { apiKey: TOKEN }, 'https://evil.example'),
      await call(DELETE, 'DELETE', undefined, 'https://evil.example'),
    ]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'bad_origin' });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('GET is 404 when no token is saved', async () => {
    expect((await get()).status).toBe(404);
  });

  it('checks the token with GET /v1/me only, saves it and answers only the masked view', async () => {
    const fetch = figma(200);
    vi.stubGlobal('fetch', fetch);
    const res = await put(TOKEN);
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['last4', 'provider', 'updatedAt']);
    expect(body).toMatchObject({ provider: 'figma', last4: 'qrst' });

    expect(fetch).toHaveBeenCalledTimes(1);
    const [checkUrl, init] = fetch.mock.calls[0]!;
    expect(checkUrl).toBe('https://api.figma.com/v1/me');
    expect(new Headers(init.headers).get('x-figma-token')).toBe(TOKEN);
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);

    const [row] = await db
      .select()
      .from(userProviderKeys)
      .where(and(eq(userProviderKeys.userId, alice), eq(userProviderKeys.provider, 'figma')));
    expect(
      decryptProviderKey(row!, { [PROVIDER_KEY_VERSION]: Buffer.from(SECRET_B64, 'base64') }),
    ).toBe(TOKEN);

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
    expect(leakSurface).not.toContain(TOKEN);
    expect(leakSurface).not.toContain('SENTINEL');
    expect(audits).toContainEqual({ action: 'provider_key.set', data: { provider: 'figma' } });
  });

  it.each([401, 403])(
    'Figma answering %i is 422 key_invalid, audited, nothing saved, never leaked',
    async (status) => {
      const id = await freshUser();
      as(id);
      vi.stubGlobal('fetch', figma(status));
      const res = await put(TOKEN);
      expect(res.status).toBe(422);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ error: 'key_invalid' });
      expect((await get()).status).toBe(404);
      const audits = await auditRows(id);
      expect(audits).toEqual([
        { action: 'provider_key.validation_failed', data: { provider: 'figma' } },
      ]);
      expect([text, JSON.stringify(audits), everythingLogged()].join('\n')).not.toContain(TOKEN);
    },
  );

  it('a Figma outage, a redirect or a timeout answers 502 and saves nothing', async () => {
    as(bob);
    vi.stubGlobal('fetch', figma(500));
    expect((await put(TOKEN)).status).toBe(502);
    vi.stubGlobal('fetch', figma(302, { headers: { location: 'https://evil.example/' } }));
    expect((await put(TOKEN)).status).toBe(502);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new DOMException(`timed out for ${TOKEN}`, 'TimeoutError');
      }),
    );
    const res = await put(TOKEN);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'key_check_unavailable' });
    expect((await get()).status).toBe(404);
    expect(await auditRows(bob)).toEqual([]);
    expect(everythingLogged()).not.toContain(TOKEN);
  });

  it('a malformed token is refused without echoing it or calling Figma', async () => {
    const fetch = figma(200);
    vi.stubGlobal('fetch', fetch);
    const res = await put('figd has SENTINEL spaces in it');
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain('SENTINEL');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('DELETE removes only the caller’s token and audits it', async () => {
    const id = await freshUser();
    as(id);
    vi.stubGlobal('fetch', figma(200));
    expect((await put(TOKEN)).status).toBe(200);

    as(bob);
    expect((await del()).status).toBe(404);

    as(id);
    expect((await get()).status).toBe(200);
    expect((await del()).status).toBe(204);
    expect((await get()).status).toBe(404);
    expect((await del()).status).toBe(404);
    expect(await auditRows(id)).toContainEqual({
      action: 'provider_key.deleted',
      data: { provider: 'figma' },
    });
  });

  it('limits PUT to 5 per minute per user', async () => {
    const fetch = figma(401);
    vi.stubGlobal('fetch', fetch);
    const id = await freshUser();
    as(id);
    for (let i = 0; i < 5; i++) expect((await put(TOKEN)).status).toBe(422);
    const limited = await put(TOKEN);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'rate_limited' });
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(fetch).toHaveBeenCalledTimes(5);
  });
});

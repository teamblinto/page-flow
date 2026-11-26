// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
// P10.6: Better Auth's own session creation (what the OAuth callback calls) writes audit_log.
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { auditLog, createDb, user } from '@page-flow/db';

const url = process.env.TEST_DATABASE_URL;
const handle = url ? createDb(url) : undefined;
const db = vi.hoisted(() => ({ current: undefined as unknown }));
db.current = handle?.db;
vi.mock('./db', () => ({ getDb: () => db.current }));
vi.mock('./env', () => ({
  env: () => ({
    APP_URL: 'https://app.example.com',
    BETTER_AUTH_SECRET: 'x'.repeat(40),
    GOOGLE_CLIENT_ID: 'id',
    GOOGLE_CLIENT_SECRET: 'secret',
    GOOGLE_WORKSPACE_DOMAIN: 'example.com',
  }),
}));

describe.skipIf(!url)('sign-in audit through Better Auth', () => {
  afterAll(() => handle?.pool.end());

  async function newUser(email: string) {
    const id = randomUUID();
    await handle!.db.insert(user).values({ id, name: 'U', email });
    return id;
  }
  const rows = (actorId: string) =>
    handle!.db.select().from(auditLog).where(eq(auditLog.actorId, actorId));

  it('a new session writes exactly one auth.sign_in row for that user', async () => {
    const { getAuth } = await import('./auth');
    const ctx = await getAuth().$context;
    const id = await newUser(`${randomUUID()}@example.com`);
    const s = await ctx.internalAdapter.createSession(id);
    expect(s?.userId).toBe(id);
    const r = await rows(id);
    expect(r.map((x) => x.action)).toEqual(['auth.sign_in']);
  });

  it('an out-of-domain account gets no session and a refused row without its email', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { getAuth } = await import('./auth');
    const ctx = await getAuth().$context;
    const email = `${randomUUID()}@outside.example`;
    const id = await newUser(email);
    await ctx.internalAdapter.createSession(id).catch(() => null);
    const r = await rows(id);
    expect(r.map((x) => [x.action, x.data])).toEqual([
      ['auth.sign_in_refused', { reason: 'domain' }],
    ]);
    expect(JSON.stringify(r)).not.toContain('outside.example');
    const signIns = await handle!.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.actorId, id), eq(auditLog.action, 'auth.sign_in')));
    expect(signIns).toEqual([]);
    warn.mockRestore();
  });
});

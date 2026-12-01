// P10.6: sign-ins, refused sign-ins, share links, publishes (D12), preview visibility, model and
// member changes, and saved provider keys (BYOK) all write audit_log.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const audit = vi.hoisted(() => vi.fn(async () => undefined));
const userRow = vi.hoisted(() => ({ email: 'ann@example.com' }));
vi.mock('@page-flow/db', async (orig) => ({
  ...(await orig<typeof import('@page-flow/db')>()),
  audit,
}));
vi.mock('./db', () => {
  const chain = { select: () => chain, from: () => chain, where: async () => [userRow] };
  return { getDb: () => chain };
});
vi.mock('./env', () => ({
  env: () => ({
    APP_URL: 'https://app.example.com',
    BETTER_AUTH_SECRET: 'x'.repeat(40),
    GOOGLE_CLIENT_ID: 'id',
    GOOGLE_CLIENT_SECRET: 'secret',
    GOOGLE_WORKSPACE_DOMAIN: 'example.com',
  }),
}));

const { getAuth } = await import('./auth');
type Hooks = {
  user: { create: { before: (u: { email: string }) => Promise<boolean> } };
  session: {
    create: {
      before: (s: { userId: string }) => Promise<boolean>;
      after: (s: { userId: string }) => Promise<void>;
    };
  };
};
const hooks = () => getAuth().options.databaseHooks as unknown as Hooks;

describe('sign-in audit (P10.6)', () => {
  beforeEach(() => {
    audit.mockClear();
    userRow.email = 'ann@example.com';
  });

  it('a successful sign-in writes auth.sign_in for the user', async () => {
    await hooks().session.create.after({ userId: 'u1' });
    expect(audit).toHaveBeenCalledWith(expect.anything(), {
      actorId: 'u1',
      action: 'auth.sign_in',
    });
  });

  it('an allowed account is not logged as refused', async () => {
    expect(await hooks().user.create.before({ email: 'ann@example.com' })).toBe(true);
    expect(await hooks().session.create.before({ userId: 'u1' })).toBe(true);
    expect(audit).not.toHaveBeenCalled();
  });

  it('a refused new account is logged without its email', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await hooks().user.create.before({ email: 'mallory@evil.example' })).toBe(false);
    expect(audit).toHaveBeenCalledWith(expect.anything(), {
      actorId: null,
      action: 'auth.sign_in_refused',
      data: { reason: 'domain' },
    });
    expect(JSON.stringify([audit.mock.calls, warn.mock.calls])).not.toMatch(
      /mallory|evil\.example/,
    );
    warn.mockRestore();
  });

  it('a session for an account that left the domain is refused and logged by id only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    userRow.email = 'ann@old-domain.example';
    expect(await hooks().session.create.before({ userId: 'u2' })).toBe(false);
    expect(audit).toHaveBeenCalledWith(expect.anything(), {
      actorId: 'u2',
      action: 'auth.sign_in_refused',
      data: { reason: 'domain' },
    });
    expect(JSON.stringify([audit.mock.calls, warn.mock.calls])).not.toMatch(/old-domain/);
    warn.mockRestore();
  });
});

const ROOT = path.join(import.meta.dirname, '../../../..');
/** Each required action and the code paths that must write it. */
const REQUIRED: Record<string, string[]> = {
  'auth.sign_in': ['apps/web/src/lib/auth.ts'],
  'auth.sign_in_refused': ['apps/web/src/lib/auth.ts'],
  'share_link.create': ['apps/web/src/app/api/projects/[id]/share-links/route.ts'],
  'share_link.revoke': ['apps/web/src/app/api/projects/[id]/share-links/route.ts'],
  'preview.visibility': ['apps/web/src/app/api/projects/[id]/preview/route.ts'],
  'model.change': ['packages/db/src/admin.ts'],
  'member.change': ['packages/db/src/admin.ts'],
  'provider_key.set': ['packages/db/src/provider-keys.ts'],
  'provider_key.deleted': ['packages/db/src/provider-keys.ts'],
  // putProviderKey, called by PUT /api/me/provider-keys/:provider and PUT /api/me/figma-token.
  'provider_key.validation_failed': ['apps/web/src/lib/provider-keys.ts'],
};

describe('audit action coverage (P10.6)', () => {
  const contracts = readFileSync(path.join(ROOT, 'docs/contracts.md'), 'utf8');

  it.each(Object.entries(REQUIRED))('%s is written by its code path', (action, files) => {
    for (const f of files) {
      const src = readFileSync(path.join(ROOT, f), 'utf8');
      expect([f, src.includes(`'${action}'`)]).toEqual([f, true]);
      expect([f, /\baudit\(|insert\(auditLog\)/.test(src)]).toEqual([f, true]);
    }
  });

  it.each([
    'apps/web/src/app/api/me/provider-keys/[provider]/route.ts',
    'apps/web/src/app/api/me/figma-token/route.ts',
  ])('%s saves keys through putProviderKey (validation_failed)', (f) => {
    expect(readFileSync(path.join(ROOT, f), 'utf8')).toMatch(/\bputProviderKey\(/);
  });

  it.each(Object.keys(REQUIRED))('%s is listed in docs/contracts.md', (action) => {
    expect(contracts).toContain(`\`${action}\``);
  });
});

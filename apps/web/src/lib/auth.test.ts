import { describe, expect, it, vi } from 'vitest';

vi.mock('./db', () => ({ getDb: vi.fn() }));
vi.mock('./env', () => ({ env: vi.fn(() => ({ GOOGLE_WORKSPACE_DOMAIN: 'example.com' })) }));

const { emailAllowed, getSession, googleProfileAllowed } = await import('./auth');

describe('getSession', () => {
  it('returns null for a session whose user is no longer allowed', async () => {
    const session = (email: string) => ({ user: { email }, session: {} });
    let current = session('ann@example.com');
    // getAuth() reuses this cached instance.
    (globalThis as { __pfAuth?: unknown }).__pfAuth = { api: { getSession: async () => current } };
    expect(await getSession(new Headers())).toBe(current);
    current = session('ann@removed.com');
    expect(await getSession(new Headers())).toBeNull();
  });
});

describe('googleProfileAllowed', () => {
  const rule = 'example.com,other.org, me@gmail.com';

  it('needs the hd claim to equal the domain that admitted the address', () => {
    expect(googleProfileAllowed(rule, 'ann@example.com', 'example.com')).toBe(true);
    expect(googleProfileAllowed(rule, 'ann@other.org', 'other.org')).toBe(true);
    // A personal Google account on a workspace address carries no hd.
    expect(googleProfileAllowed(rule, 'ann@example.com', undefined)).toBe(false);
    expect(googleProfileAllowed(rule, 'ann@example.com', 'other.org')).toBe(false);
    expect(googleProfileAllowed(rule, 'ann@evil.com', 'evil.com')).toBe(false);
  });

  it('exempts exact-account rules from hd', () => {
    expect(googleProfileAllowed(rule, 'Me@gmail.com', undefined)).toBe(true);
    expect(googleProfileAllowed(rule, 'you@gmail.com', undefined)).toBe(false);
  });
});

describe('emailAllowed', () => {
  it('allows any address in a domain rule, case-insensitively', () => {
    expect(emailAllowed('example.com', 'Ann@Example.com')).toBe(true);
    expect(emailAllowed('example.com', 'ann@other.com')).toBe(false);
    expect(emailAllowed('example.com', 'ann@evil-example.com')).toBe(false);
  });

  it('allows only the exact account for an email rule', () => {
    expect(emailAllowed('me@gmail.com', 'ME@gmail.com')).toBe(true);
    expect(emailAllowed('me@gmail.com', 'other@gmail.com')).toBe(false);
    expect(emailAllowed('me@gmail.com', 'xme@gmail.com')).toBe(false);
  });

  it('allows any entry of a comma-separated list', () => {
    const rule = 'a@gmail.com, B@gmail.com,example.com';
    expect(emailAllowed(rule, 'a@gmail.com')).toBe(true);
    expect(emailAllowed(rule, 'b@gmail.com')).toBe(true);
    expect(emailAllowed(rule, 'ann@example.com')).toBe(true);
    expect(emailAllowed(rule, 'c@gmail.com')).toBe(false);
    expect(emailAllowed(' , ', 'a@gmail.com')).toBe(false);
  });
});

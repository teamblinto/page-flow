import { describe, expect, it, vi } from 'vitest';

vi.mock('./db', () => ({ getDb: vi.fn() }));
vi.mock('./env', () => ({ env: vi.fn() }));

const { emailAllowed } = await import('./auth');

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
});

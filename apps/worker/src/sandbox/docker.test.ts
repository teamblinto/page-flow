import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { assertMountDir } from './docker.js';

vi.mock('../env.js', () => ({ env: { DOCKER_HOST: 'unix:///var/run/docker.sock' } }));

describe('assertMountDir', () => {
  const job = randomUUID();

  it.each(['shop', `.builds/shop/3-${job}`])('accepts %s', (dir) => {
    expect(() => assertMountDir('shop', dir)).not.toThrow();
  });

  it.each([
    '.',
    '',
    '..',
    '../shop',
    '.builds',
    '.builds/shop',
    '.builds/shop/3',
    `.builds/shop/3-${job}/..`,
    `.builds/other/3-${job}`,
    'other',
    'shop/src',
    '/srv/workspaces/shop',
  ])('rejects %j', (dir) => {
    expect(() => assertMountDir('shop', dir)).toThrow(/invalid mount dir/);
  });

  it('rejects a bad slug', () => {
    expect(() => assertMountDir('..', '..')).toThrow(/invalid slug/);
  });
});

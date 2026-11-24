import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cacheControlFor, resolveSafePath } from './static.js';

const root = path.resolve('/srv/previews/acme/current');

describe('resolveSafePath', () => {
  it('maps normal paths under the root', () => {
    expect(resolveSafePath(root, '/')).toBe(root);
    expect(resolveSafePath(root, '/assets/app.js')).toBe(path.join(root, 'assets', 'app.js'));
    expect(resolveSafePath(root, '/a%20b.html')).toBe(path.join(root, 'a b.html'));
    expect(resolveSafePath(root, '/a/./b//c')).toBe(path.join(root, 'a', 'b', 'c'));
  });
  it('rejects traversal, null bytes, backslashes and bad encoding', () => {
    for (const p of [
      '/../x',
      '/a/../../x',
      '/%2e%2e/x',
      '/..%2fx',
      '/a%00b',
      '/a%5c..%5cx',
      '/%E0%A4%A',
      'x',
      '/..',
    ]) {
      expect(resolveSafePath(root, p), p).toBeNull();
    }
  });
});

describe('cacheControlFor', () => {
  it('caches hashed assets forever and revalidates HTML', () => {
    expect(cacheControlFor('/assets/index-abc.js', '/r/assets/index-abc.js')).toContain(
      'immutable',
    );
    expect(cacheControlFor('/about', '/r/about.html')).toBe('no-cache');
    expect(cacheControlFor('/favicon.ico', '/r/favicon.ico')).toContain('max-age=0');
  });
});

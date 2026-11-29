import { describe, expect, it } from 'vitest';
import { safeNextPath } from './safe-next';

describe('safeNextPath', () => {
  it('keeps same-origin paths', () => {
    expect(safeNextPath('/projects/1?tab=a')).toBe('/projects/1?tab=a');
  });

  it.each([
    undefined,
    ['/x'],
    'https://evil.com',
    '//evil.com',
    '/\\evil.com',
    '/\\/evil.com',
    '/.//evil.com',
    'x',
  ])('rejects %j', (next) => {
    expect(safeNextPath(next)).toBe('/projects');
  });
});

import { SLUG_REGEX } from '@page-flow/shared';
import { describe, expect, it } from 'vitest';
import { slugify } from './slugify';

describe('slugify', () => {
  it.each([
    ['Acme Spring Sale', 'acme-spring-sale'],
    ['  --Hello,   World!--  ', 'hello-world'],
    ['Café Déjà Vu', 'cafe-deja-vu'],
    ['2026 Launch #1', '2026-launch-1'],
    ['!!!', ''],
  ])('%j -> %j', (name, slug) => {
    expect(slugify(name)).toBe(slug);
  });

  it('caps at 40 chars without a trailing hyphen', () => {
    const s = slugify('a'.repeat(39) + ' bcd');
    expect(s).toBe('a'.repeat(39));
    expect(SLUG_REGEX.test(s)).toBe(true);
  });
});

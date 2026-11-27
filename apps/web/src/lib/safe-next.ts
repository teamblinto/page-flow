const BASE = 'http://same.origin';

export function safeNextPath(next: unknown): string {
  if (typeof next !== 'string' || !next.startsWith('/')) return '/projects';
  const url = new URL(next, BASE);
  // '/.//evil.com' normalises to the path '//evil.com', which a redirect reads as another host (P10.7 F5).
  if (url.origin !== BASE || url.pathname.startsWith('//')) return '/projects';
  return `${url.pathname}${url.search}`;
}

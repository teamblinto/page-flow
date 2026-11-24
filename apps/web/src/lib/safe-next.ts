const BASE = 'http://same.origin';

export function safeNextPath(next: unknown): string {
  if (typeof next !== 'string' || !next.startsWith('/')) return '/projects';
  const url = new URL(next, BASE);
  return url.origin === BASE ? `${url.pathname}${url.search}` : '/projects';
}

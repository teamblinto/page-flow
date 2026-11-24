import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const API_DIR = path.join(import.meta.dirname, '../app/api');
const UNWRAPPED = new Set(['auth/[...all]', 'health', 'webhooks/github']);

const routeFiles = (readdirSync(API_DIR, { recursive: true }) as string[])
  .map((p) => p.replaceAll('\\', '/'))
  .filter((p) => p.endsWith('/route.ts'));

describe('API routes', () => {
  it.each(routeFiles)('%s uses the route() wrapper unless allow-listed', (file) => {
    const dir = file.slice(0, -'/route.ts'.length);
    const wrapped = readFileSync(path.join(API_DIR, file), 'utf8').includes('route(');
    expect(wrapped || UNWRAPPED.has(dir)).toBe(true);
  });

  it('allow-list has no stale entries', () => {
    const dirs = new Set(routeFiles.map((f) => f.slice(0, -'/route.ts'.length)));
    for (const dir of UNWRAPPED) expect(dirs).toContain(dir);
  });
});

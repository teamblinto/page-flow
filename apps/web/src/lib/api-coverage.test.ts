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

const LIB_DIR = import.meta.dirname;
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** Text of `export const NAME = ...` up to the next top-level export (or EOF). */
function exportBlock(src: string, name: string): string | null {
  const m = new RegExp(`^export const ${name}\\b`, 'm').exec(src);
  if (!m) return null;
  const rest = src.slice(m.index + m[0].length);
  const next = rest.search(/^export /m);
  return m[0] + (next === -1 ? rest : rest.slice(0, next));
}

/** Each exported handler of a route file, following `export const GET = name;` into lib/. */
function handlers(file: string): { method: string; source: string; where: string }[] {
  const src = readFileSync(path.join(API_DIR, file), 'utf8');
  const out = [];
  for (const method of METHODS) {
    if (
      new RegExp(`export (async )?function ${method}\\b|export \\{[^}]*\\bas ${method}\\b`).test(
        src,
      )
    )
      throw new Error(`${file}: ${method} is not a route() const`);
    const block = exportBlock(src, method);
    if (!block) continue;
    const alias = new RegExp(`^export const ${method} = (\\w+);`).exec(block);
    if (!alias) {
      out.push({ method, source: block, where: file });
      continue;
    }
    const imp = new RegExp(`import \\{[^}]*\\b${alias[1]}\\b[^}]*\\} from '@/lib/([\\w-]+)'`).exec(
      src,
    );
    if (!imp) throw new Error(`${file}: cannot follow ${method} = ${alias[1]}`);
    const lib = readFileSync(path.join(LIB_DIR, `${imp[1]}.ts`), 'utf8');
    const target = exportBlock(lib, alias[1]!);
    if (!target) throw new Error(`lib/${imp[1]}.ts has no export ${alias[1]}`);
    out.push({ method, source: target, where: `lib/${imp[1]}.ts` });
  }
  return out;
}

describe('project routes declare minRole (P10.5)', () => {
  const projectRoutes = routeFiles.filter((f) => f.startsWith('projects/[id]/'));
  const all = projectRoutes.flatMap((f) => handlers(f).map((h) => ({ file: f, ...h })));

  it('finds every handler under projects/[id]', () => {
    expect(projectRoutes.length).toBeGreaterThanOrEqual(11);
    expect(all.length).toBeGreaterThanOrEqual(13);
  });

  it.each(all)('$method $file declares minRole (in $where)', ({ source }) => {
    expect(source).toMatch(/route\(\s*\{[^}]*\bminRole:\s*'(viewer|member|admin)'/s);
  });

  it('follows re-exports such as assets/route.ts -> lib/assets.ts', () => {
    const assets = handlers('projects/[id]/assets/route.ts');
    expect(assets.map((h) => [h.method, h.where])).toEqual([
      ['GET', 'lib/assets.ts'],
      ['POST', 'lib/assets.ts'],
    ]);
  });

  it('the scan rejects a handler without minRole', () => {
    expect('export const POST = route({ body: x }, async () => {});').not.toMatch(
      /route\(\s*\{[^}]*\bminRole:\s*'(viewer|member|admin)'/s,
    );
  });
});

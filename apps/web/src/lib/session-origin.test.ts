// P10.1: session cookie, Origin and content-type checks on every write, and no writes on GET.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createDb } from '@page-flow/db';
import { afterAll, describe, expect, it, vi } from 'vitest';

const APP_URL = 'https://app.example.com';
const testEnv = {
  APP_URL,
  ROOT_DOMAIN: 'example.com',
  BETTER_AUTH_SECRET: 'x'.repeat(40),
  GOOGLE_CLIENT_ID: 'id',
  GOOGLE_CLIENT_SECRET: 'secret',
  GOOGLE_WORKSPACE_DOMAIN: 'example.com',
  PREVIEW_TOKEN_SECRET: 'p'.repeat(40),
  GITHUB_WEBHOOK_SECRET: 'w',
  WORKSPACES_DIR: '/tmp/ws',
  ASSETS_DIR: '/tmp/assets',
  LP_KIT_VERSION: '0.0.0-fixture',
  PROVIDER_KEY_SECRET: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
};
const url = process.env.TEST_DATABASE_URL;
// The real DB only for the sign-in round trip.
const dbHandle = url ? createDb(url) : undefined;
const db = vi.hoisted(() => ({ current: undefined as unknown }));
db.current = dbHandle?.db;
afterAll(() => dbHandle?.pool.end());

vi.mock('./env', () => ({ env: () => testEnv }));
// Route checks are asserted to answer before getSession, so no query can run; Better Auth only
// needs a handle to build its adapter.
vi.mock('./db', () => ({ getDb: () => db.current ?? {} }));
const getSession = vi.hoisted(() => vi.fn());
vi.mock('./auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./auth')>()),
  getSession,
}));

const API_DIR = path.join(import.meta.dirname, '../app/api');
const routeFiles = (readdirSync(API_DIR, { recursive: true }) as string[])
  .map((p) => p.replaceAll('\\', '/'))
  .filter((p) => p.endsWith('/route.ts'));
// Better Auth checks Origin itself (tested below); the GitHub webhook is server-to-server and HMAC-verified.
const NOT_BROWSER_WRITES = new Set(['auth/[...all]', 'webhooks/github']);
const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;

const mutating = routeFiles.flatMap((file) => {
  const dir = file.slice(0, -'/route.ts'.length);
  if (NOT_BROWSER_WRITES.has(dir)) return [];
  const src = readFileSync(path.join(API_DIR, file), 'utf8');
  return WRITE_METHODS.filter((m) =>
    new RegExp(`export (const|async function|function) ${m}\\b`).test(src),
  ).map((method) => ({ dir, method, multipart: src.includes('postAssets') && method === 'POST' }));
});

type Handler = (
  req: Request,
  ctx: { params: Promise<Record<string, string>> },
) => Promise<Response>;
const params = {
  params: Promise.resolve({
    id: '00000000-0000-4000-8000-000000000001',
    specId: '00000000-0000-4000-8000-000000000002',
    n: '1',
  }),
};
const call = async (dir: string, method: string, headers: Record<string, string>) => {
  const mod = (await import(/* @vite-ignore */ path.join(API_DIR, dir, 'route.ts'))) as Record<
    string,
    Handler
  >;
  const req = new Request(`${APP_URL}/api/${dir}`, { method, headers, body: '{}' });
  return mod[method]!(req, params);
};

describe('session cookie (P10.1)', () => {
  it('every Better Auth cookie is __Host-, Secure, HttpOnly, Path=/ and has no Domain', async () => {
    const { getAuth } = await import('./auth');
    const ctx = await getAuth().$context;
    const cookies = Object.values(ctx.authCookies);
    expect(cookies.map((c) => c.name)).toContain('__Host-pf.session_token');
    for (const c of cookies) {
      expect(c.name.startsWith('__Host-')).toBe(true);
      expect(c.attributes).toMatchObject({ secure: true, httpOnly: true, path: '/' });
      expect(c.attributes).not.toHaveProperty('domain');
    }
    const advanced = ctx.options.advanced as { crossSubDomainCookies?: { enabled?: boolean } };
    expect(advanced.crossSubDomainCookies?.enabled).toBeFalsy();
  });

  it.skipIf(!url)('a real Set-Cookie from Better Auth carries the same attributes', async () => {
    const { getAuth } = await import('./auth');
    const res = await getAuth().handler(
      new Request(`${APP_URL}/api/auth/sign-in/social`, {
        method: 'POST',
        headers: { origin: APP_URL, 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'google', callbackURL: '/' }),
      }),
    );
    const set = res.headers.getSetCookie();
    expect(set.length).toBeGreaterThan(0);
    for (const c of set) {
      const [nameValue, ...attrs] = c.split(';').map((s) => s.trim());
      const lower = attrs.map((a) => a.toLowerCase());
      expect(nameValue!.startsWith('__Host-')).toBe(true);
      expect(lower).toContain('secure');
      expect(lower).toContain('httponly');
      expect(lower).toContain('path=/');
      expect(lower.some((a) => a.startsWith('domain='))).toBe(false);
    }
  });

  // Better Auth checks Origin when the request carries cookies, which is what a CSRF write needs.
  it('Better Auth refuses a cookie-bearing write from a foreign Origin', async () => {
    const { getAuth } = await import('./auth');
    const res = await getAuth().handler(
      new Request(`${APP_URL}/api/auth/sign-in/social`, {
        method: 'POST',
        headers: {
          origin: 'https://evil.example',
          cookie: '__Host-pf.session_token=x',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ provider: 'google', callbackURL: '/' }),
      }),
    );
    expect(res.status).toBe(403);
  });
});

describe('writes through route() (P10.1)', () => {
  it('finds the mutating routes', () => {
    expect(mutating.length).toBeGreaterThanOrEqual(12);
  });

  it.each(mutating)(
    '$method /api/$dir: foreign or missing Origin → 403',
    async ({ dir, method }) => {
      getSession.mockClear();
      for (const origin of ['https://evil.example', 'https://x.preview.example.com', null]) {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (origin) headers.origin = origin;
        const res = await call(dir, method, headers);
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'bad_origin' });
      }
      expect(getSession).not.toHaveBeenCalled();
    },
  );

  it.each(mutating)(
    '$method /api/$dir: non-JSON body → 415',
    async ({ dir, method, multipart }) => {
      getSession.mockClear();
      const wrong = multipart
        ? ['application/json', 'text/plain']
        : ['text/plain', 'multipart/form-data; boundary=x', 'application/x-www-form-urlencoded'];
      for (const type of wrong) {
        const res = await call(dir, method, { origin: APP_URL, 'content-type': type });
        expect(res.status).toBe(415);
      }
      expect(getSession).not.toHaveBeenCalled();
    },
  );
});

// shortcut: a text scan, not a call graph. It covers the GET handler body and one level of
// re-export into lib/, not helpers those call; upgrade to a TS-AST walk if GET handlers start
// delegating to shared helpers.
const FORBIDDEN_IN_GET = /\.insert\(|\.update\(|\.delete\(|\baudit\(|\bcreateVersion\(|\.send\(/;

/** Source of `export const NAME = ...` / `export (async) function NAME` up to the next top-level export. */
function exportedBlock(src: string, name: string): string | null {
  const m = new RegExp(`^export (?:const ${name}\\b|(?:async )?function ${name}\\b)`, 'm').exec(
    src,
  );
  if (!m) return null;
  const rest = src.slice(m.index + m[0].length);
  const next = rest.search(/^export /m);
  return m[0] + (next === -1 ? rest : rest.slice(0, next));
}

function getHandlerSource(file: string): string | null {
  const src = readFileSync(file, 'utf8');
  const block = exportedBlock(src, 'GET');
  if (!block) return null;
  const alias = /^export const GET = (\w+);/.exec(block);
  if (!alias) return block;
  const imp = new RegExp(`import \\{[^}]*\\b${alias[1]}\\b[^}]*\\} from '@/lib/([\\w-]+)'`).exec(
    src,
  );
  if (!imp) throw new Error(`cannot follow GET = ${alias[1]} in ${file}`);
  const lib = readFileSync(path.join(import.meta.dirname, `${imp[1]}.ts`), 'utf8');
  const target = exportedBlock(lib, alias[1]!);
  if (!target) throw new Error(`no export ${alias[1]} in lib/${imp[1]}.ts`);
  return target;
}

describe('GET has no side effects (P10.1)', () => {
  // Better Auth's GET endpoints include the OAuth callback, which must create the session.
  const gets = routeFiles.filter((f) => !f.startsWith('auth/'));

  it.each(gets)('GET in %s does not write', (file) => {
    const block = getHandlerSource(path.join(API_DIR, file));
    if (block) expect(block).not.toMatch(FORBIDDEN_IN_GET);
  });

  it('the scan sees writes, including through a lib re-export', () => {
    expect(`export const GET = route({}, async () => { await db.insert(x).values({}); });`).toMatch(
      FORBIDDEN_IN_GET,
    );
    expect(getHandlerSource(path.join(API_DIR, 'projects/[id]/assets/route.ts'))).toContain(
      'export const listAssets',
    );
    for (const w of ['db.update(t)', 'tx.delete(t)', 'audit(db, {})', 'createVersion(db, {})']) {
      expect(w).toMatch(FORBIDDEN_IN_GET);
    }
  });
});

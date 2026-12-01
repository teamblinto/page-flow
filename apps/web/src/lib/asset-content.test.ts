import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assets, createDb, user } from '@page-flow/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ASSET_CONTENT_CACHE, getAssetContent } from './asset-content';
import { createProject } from './projects';

const session = vi.hoisted(() => ({ userId: '' }));
const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('./auth', () => ({
  getSession: async () => (session.userId ? { user: { id: session.userId } } : null),
}));
vi.mock('./db', () => ({ getDb: () => holder.db }));

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('GET /api/projects/:id/assets/:assetId/content', () => {
  const { db, pool } = createDb(url ?? '');
  holder.db = db;
  const owner = randomUUID();
  const stranger = randomUUID();
  let assetsDir = '';
  let projectId = '';
  let otherProjectId = '';
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

  const get = (pid: string, assetId: string) =>
    getAssetContent(
      new Request(`http://localhost:3000/api/projects/${pid}/assets/${assetId}/content`),
      { params: Promise.resolve({ id: pid, assetId }) },
    );

  /** A processed image row (and, unless `file: false`, its file) in `pid`. */
  async function image(
    pid: string,
    opts: {
      bytes?: Buffer;
      status?: 'pending' | 'ready' | 'failed';
      mime?: string | null;
      hash?: string | null;
      file?: false | Buffer | 'symlink';
      source?: 'upload' | 'figma';
    } = {},
  ) {
    const bytes = opts.bytes ?? Buffer.from(`png-${randomUUID()}`);
    const hash = opts.hash === undefined ? sha(bytes) : opts.hash;
    const mime = opts.mime === undefined ? 'image/png' : opts.mime;
    const [row] = await db
      .insert(assets)
      .values({
        projectId: pid,
        hash: sha(Buffer.from(randomUUID())),
        size: bytes.length,
        mime: 'image/png',
        filename: 'a.png',
        path:
          opts.source === 'figma' ? 'figma:AbCdEfGhIj1234/render' : `raw/${pid}/${randomUUID()}`,
        source: opts.source ?? 'upload',
        status: opts.status ?? 'ready',
        processedHash: hash,
        processedMime: mime,
      })
      .returning();
    if (opts.file !== false && hash) {
      const dir = path.join(assetsDir, 'processed', pid);
      await mkdir(dir, { recursive: true });
      const target = path.join(dir, `${hash}.png`);
      if (opts.file === 'symlink') {
        const real = path.join(assetsDir, `real-${hash}.png`);
        await writeFile(real, bytes);
        await symlink(real, target);
      } else {
        await writeFile(target, opts.file ?? bytes);
      }
    }
    return { id: row!.id, bytes };
  }

  beforeAll(async () => {
    assetsDir = await mkdtemp(path.join(tmpdir(), 'pf-web-content-'));
    for (const [k, v] of Object.entries({
      DATABASE_URL: 'postgres://localhost/test',
      APP_URL: 'http://localhost:3000',
      ROOT_DOMAIN: 'localhost',
      BETTER_AUTH_SECRET: 'x'.repeat(32),
      GOOGLE_CLIENT_ID: 'id',
      GOOGLE_CLIENT_SECRET: 'secret',
      GOOGLE_WORKSPACE_DOMAIN: 'example.com',
      PREVIEW_TOKEN_SECRET: 'y'.repeat(32),
      GITHUB_WEBHOOK_SECRET: 'hook',
      WORKSPACES_DIR: '/tmp/ws',
      ASSETS_DIR: assetsDir,
      LP_KIT_VERSION: '1.4.0',
      PROVIDER_KEY_SECRET: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    }))
      vi.stubEnv(k, v);
    await db.insert(user).values([
      { id: owner, name: 'Owner', email: `${owner}@example.com` },
      { id: stranger, name: 'Stranger', email: `${stranger}@example.com` },
    ]);
    projectId = (
      await createProject(db, { name: 'C', slug: `c-${owner.slice(0, 8)}`, ownerId: owner })
    ).id;
    otherProjectId = (
      await createProject(db, { name: 'D', slug: `d-${owner.slice(0, 8)}`, ownerId: owner })
    ).id;
    session.userId = owner;
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(assetsDir, { recursive: true, force: true });
    await pool.end();
  });

  it('serves a ready image’s processed bytes with safe headers', async () => {
    const { id, bytes } = await image(projectId);
    const res = await get(projectId, id);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe(ASSET_CONTENT_CACHE);
    expect(res.headers.get('cache-control')).toMatch(/^private, max-age=\d+$/);
    expect(res.headers.get('content-disposition')).toBe('inline');
  });

  it('serves a figma render the same way', async () => {
    const { id, bytes } = await image(projectId, { source: 'figma' });
    const res = await get(projectId, id);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
  });

  it.each<[string, () => Promise<{ pid: string; id: string }>]>([
    [
      'another project’s asset',
      async () => ({ pid: otherProjectId, id: (await image(projectId)).id }),
    ],
    [
      'a pending asset',
      async () => ({
        pid: projectId,
        id: (await image(projectId, { status: 'pending', hash: null, mime: null })).id,
      }),
    ],
    [
      'a ready PDF (no processed hash)',
      async () => ({
        pid: projectId,
        id: (await image(projectId, { hash: null, mime: null })).id,
      }),
    ],
    [
      'a processed mime that is not a served image type',
      async () => ({ pid: projectId, id: (await image(projectId, { mime: 'image/svg+xml' })).id }),
    ],
    [
      'a symlink in the processed folder',
      async () => ({ pid: projectId, id: (await image(projectId, { file: 'symlink' })).id }),
    ],
    [
      'a file whose bytes do not match the hash',
      async () => ({
        pid: projectId,
        id: (await image(projectId, { file: Buffer.from('tampered') })).id,
      }),
    ],
    [
      'a missing file',
      async () => ({ pid: projectId, id: (await image(projectId, { file: false })).id }),
    ],
    ['an unknown id', async () => ({ pid: projectId, id: randomUUID() })],
    ['a malformed id', async () => ({ pid: projectId, id: '../../etc/passwd' })],
  ])('404s for %s without revealing a path', async (_, make) => {
    const { pid, id } = await make();
    const res = await get(pid, id);
    expect(res.status).toBe(404);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'not_found' });
    expect(text).not.toContain(assetsDir);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(assetsDir);
  });

  it('404s for a user who is not a member, 401 without a session', async () => {
    const { id } = await image(projectId);
    session.userId = stranger;
    expect((await get(projectId, id)).status).toBe(404);
    session.userId = '';
    expect((await get(projectId, id)).status).toBe(401);
    session.userId = owner;
  });
});

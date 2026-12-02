import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assets, createDb, user } from '@page-flow/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { listAssets, postAssets } from './assets';
import { createProject } from './projects';

const userId = randomUUID();
const holder = vi.hoisted(() => ({ db: undefined as unknown }));
const queue = vi.hoisted(() => ({ enqueue: vi.fn(async () => 'job') }));
vi.mock('./auth', () => ({ getSession: async () => ({ user: { id: userId } }) }));
vi.mock('./db', () => ({ getDb: () => holder.db }));
vi.mock('./queue', () => queue);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('/api/projects/:id/assets', () => {
  const { db, pool } = createDb(url ?? '');
  holder.db = db;
  let assetsDir = '';
  let projectId = '';
  let otherProjectId = '';

  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  async function upload(id: string, name: string, bytes: Buffer, type = 'image/png') {
    const fd = new FormData();
    fd.append('file', new File([new Uint8Array(bytes)], name, { type }));
    const draft = new Request('http://localhost:3000/x', { method: 'POST', body: fd });
    const body = await draft.arrayBuffer();
    const req = new Request(`http://localhost:3000/api/projects/${id}/assets`, {
      method: 'POST',
      headers: {
        origin: 'http://localhost:3000',
        'content-type': draft.headers.get('content-type')!,
        'content-length': String(body.byteLength),
      },
      body,
    });
    return postAssets(req, ctx(id));
  }
  const list = (id: string) =>
    listAssets(new Request(`http://localhost:3000/api/projects/${id}/assets`), ctx(id));

  beforeAll(async () => {
    assetsDir = await mkdtemp(path.join(tmpdir(), 'pf-web-assets-'));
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
    const otherId = randomUUID();
    await db.insert(user).values([
      { id: userId, name: 'Owner', email: `${userId}@example.com` },
      { id: otherId, name: 'Other', email: `${otherId}@example.com` },
    ]);
    projectId = (
      await createProject(db, { name: 'A', slug: `a-${userId.slice(0, 8)}`, ownerId: userId })
    ).id;
    otherProjectId = (
      await createProject(db, { name: 'O', slug: `o-${otherId.slice(0, 8)}`, ownerId: otherId })
    ).id;
  });
  beforeEach(() => vi.clearAllMocks());
  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool.end();
    await rm(assetsDir, { recursive: true, force: true });
  });

  it('stores a PNG with appended HTML raw as image/png, pending, and queues asset-process', async () => {
    const bytes = Buffer.concat([PNG, Buffer.from('<html><script>alert(1)</script></html>')]);
    const res = await upload(projectId, 'evil.html', bytes, 'text/html');
    expect(res.status).toBe(201);
    const [a] = (await res.json()).assets;
    expect(a).toMatchObject({ mime: 'image/png', status: 'pending', filename: 'evil.html' });
    const [row] = await db.select().from(assets).where(eq(assets.id, a.id));
    expect(row!.path).toBe(`raw/${projectId}/${row!.hash}.png`);
    expect(await readFile(path.join(assetsDir, row!.path))).toEqual(bytes);
    expect((await stat(path.join(assetsDir, 'processed', projectId))).isDirectory()).toBe(true);
    expect(queue.enqueue).toHaveBeenCalledWith('asset-process', { projectId, assetId: a.id });
  });

  it('stores a repeated upload once and leaves no temp file behind', async () => {
    const bytes = Buffer.concat([PNG, Buffer.from(randomUUID())]);
    await upload(projectId, 'a.png', bytes);
    const res = await upload(projectId, 'b.png', bytes);
    expect(res.status).toBe(201);
    const [a] = (await res.json()).assets;
    const names = await readdir(path.join(assetsDir, 'raw', projectId));
    expect(names.filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(names).toContain(`${a.hash}.png`);
  });

  it('accepts an SVG for rasterising', async () => {
    const res = await upload(projectId, 'logo.png', Buffer.from('<svg onload="x()"></svg>'));
    expect((await res.json()).assets[0].mime).toBe('image/svg+xml');
  });

  it('rejects a disallowed type whatever the client claims, and queues nothing', async () => {
    const res = await upload(projectId, 'a.png', Buffer.from('<html></html>'), 'image/png');
    expect(res.status).toBe(415);
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("lists only the caller's project's ready uploads", async () => {
    const base = { size: 1, mime: 'image/png', filename: 'f.png', path: 'raw/x' };
    await db.insert(assets).values([
      { ...base, projectId, hash: 'r', status: 'ready', filename: 'mine.png' },
      { ...base, projectId, hash: 'f', status: 'failed' },
      { ...base, projectId: otherProjectId, hash: 'o', status: 'ready', filename: 'theirs.png' },
      // D29e: Figma assets are not uploads; the brief UI never lists them.
      {
        ...base,
        projectId,
        hash: 'g',
        status: 'ready',
        source: 'figma',
        filename: 'figma.png',
        path: 'figma:AbCdEfGhIj1234/render',
      },
    ]);
    const res = await list(projectId);
    expect(res.status).toBe(200);
    const listed = (await res.json()).assets;
    expect(listed.map((a: { filename: string }) => a.filename)).toEqual(['mine.png']);
    expect(Object.keys(listed[0]).sort()).toEqual(['filename', 'id', 'mime', 'size', 'status']);
    expect((await list(otherProjectId)).status).toBe(404);
  });
});

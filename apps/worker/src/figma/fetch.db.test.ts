// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database. Figma and Docker are faked; the
// cache, the token row and the assets are real.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assets,
  createDb,
  figmaCache,
  projects,
  setProviderKey,
  user,
  userProviderKeys,
} from '@page-flow/db';
import { encryptProviderKey, FIGMA_TOKEN_PROVIDER } from '@page-flow/shared';
import type { Ctx } from '../jobs/run.js';
import { FigmaFetchError } from './errors.js';
import { fetchFigmaDesignWith } from './fetch.js';
import { figmaFixtureFetch, loadFigmaFixture } from './fixtures/index.js';
import { figmaDeps } from './index.js';

const fake = vi.hoisted(() => ({ runOneShot: vi.fn() }));
const dirs = await vi.hoisted(async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { randomBytes } = await import('node:crypto');
  const base = await mkdtemp(join(tmpdir(), 'pf-figma-db-'));
  return {
    base,
    assets: join(base, 'assets'),
    workspaces: join(base, 'workspaces'),
    secret: randomBytes(32),
  };
});
vi.mock('../sandbox/docker.js', () => fake);
vi.mock('../env.js', () => ({
  env: {
    INTAKE_IMAGE: 'page-flow-intake:test',
    ASSETS_DIR: dirs.assets,
    ASSETS_HOST_DIR: '/host/assets',
    WORKSPACES_DIR: dirs.workspaces,
    WORKSPACES_HOST_DIR: '/host/workspaces',
    PROVIDER_KEY_SECRET: dirs.secret,
  },
}));

const url = process.env.TEST_DATABASE_URL;
const TOKEN = 'figd_DB-SECRET-TOKEN-value-0987654321';
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const toLocal = (p: string) =>
  p.replace(/^\/host\/workspaces/, dirs.workspaces).replace(/^\/host\/assets/, dirs.assets);

describe.skipIf(!url)('fetchFigmaDesign with the database', () => {
  const { db, pool } = createDb(url ?? '');
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const ctx = { db, boss: {}, log } as unknown as Ctx;
  const userId = randomUUID();
  const fx = loadFigmaFixture('saas-landing');

  async function newProject() {
    const [p] = await db
      .insert(projects)
      .values({
        slug: `fg-${randomUUID().slice(0, 8)}`,
        name: 'F',
        ownerId: userId,
        kitVersion: '0.0.0',
      })
      .returning();
    await mkdir(path.join(dirs.assets, 'processed', p!.id), { recursive: true });
    return p!.id;
  }

  const run = (projectId: string, uid = userId) => {
    const { fetch, requests } = figmaFixtureFetch(fx);
    const deps = { ...figmaDeps(ctx), fetch };
    const p = fetchFigmaDesignWith(
      log,
      {
        projectId,
        userId: uid,
        url: fx.parsedUrl,
        jobId: randomUUID(),
        signal: new AbortController().signal,
      },
      deps,
    );
    return { p, requests };
  };

  beforeAll(async () => {
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
    await setProviderKey(db, {
      userId,
      provider: FIGMA_TOKEN_PROVIDER,
      encrypted: encryptProviderKey({
        plaintext: TOKEN,
        userId,
        provider: FIGMA_TOKEN_PROVIDER,
        secret: dirs.secret,
      }),
      last4: TOKEN.slice(-4),
    });
  });
  beforeEach(() => {
    vi.clearAllMocks();
    fake.runOneShot.mockImplementation(
      async (o: { readOnlyBinds: [string, string][]; writableBind: [string, string] }) => {
        const bytes = await readFile(toLocal(o.readOnlyBinds[0]![0]));
        const hash = sha(bytes);
        await writeFile(path.join(toLocal(o.writableBind[0]), `${hash}.png`), bytes);
        return {
          exitCode: 0,
          output: '',
          stdout: JSON.stringify({ hash, mime: 'image/png', width: 2, height: 2 }),
        };
      },
    );
  });
  afterAll(async () => {
    await pool.end();
    await rm(dirs.base, { recursive: true, force: true });
  });

  it('caches per project and version, and inserts ready figma assets once', async () => {
    const projectId = await newProject();
    const first = run(projectId);
    const out = await first.p;
    expect(out.design).toEqual(fx.expected);

    const rows = await db.select().from(figmaCache).where(eq(figmaCache.projectId, projectId));
    expect(rows.map((r) => r.kind).sort()).toEqual([
      'image_fills',
      'renders',
      'styles',
      'variables',
    ]);
    expect(rows.every((r) => r.version === fx.version && r.fileKey === fx.fileKey)).toBe(true);

    const figmaAssets = await db
      .select()
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.source, 'figma')));
    expect(figmaAssets).toHaveLength(2);
    const render = figmaAssets.find((a) => a.id === out.render.assetId)!;
    expect(render).toMatchObject({
      status: 'ready',
      path: `figma:${fx.fileKey}/render`,
      processedHash: out.render.processedHash,
      processedMime: 'image/png',
      createdBy: userId,
    });

    // Same project, same version: one Figma call (the node tree), and the same asset rows come back.
    const second = run(projectId);
    const again = await second.p;
    expect(second.requests.filter((r) => r.endpoint !== 'download').map((r) => r.endpoint)).toEqual(
      ['nodes'],
    );
    expect(again.render.assetId).toBe(out.render.assetId);
    expect(
      await db
        .select()
        .from(assets)
        .where(and(eq(assets.projectId, projectId), eq(assets.source, 'figma'))),
    ).toHaveLength(2);

    // Another project never reads this project's cache.
    const other = run(await newProject());
    await other.p;
    expect(other.requests.filter((r) => r.endpoint !== 'download').length).toBeGreaterThan(1);
  });

  it('fails no_token for a user without a saved Figma token', async () => {
    const stranger = randomUUID();
    await db.insert(user).values({ id: stranger, name: 'S', email: `${stranger}@example.com` });
    const { p, requests } = run(await newProject(), stranger);
    await expect(p).rejects.toMatchObject({ code: 'no_token' });
    expect(requests).toHaveLength(0);
  });

  it('fails token_unreadable for a token row copied from another user', async () => {
    const thief = randomUUID();
    await db.insert(user).values({ id: thief, name: 'T', email: `${thief}@example.com` });
    const [row] = await db
      .select()
      .from(userProviderKeys)
      .where(
        and(
          eq(userProviderKeys.userId, userId),
          eq(userProviderKeys.provider, FIGMA_TOKEN_PROVIDER),
        ),
      );
    await db.insert(userProviderKeys).values({
      userId: thief,
      provider: FIGMA_TOKEN_PROVIDER,
      ciphertext: row!.ciphertext,
      iv: row!.iv,
      authTag: row!.authTag,
      keyVersion: row!.keyVersion,
      last4: row!.last4,
    });
    const { p } = run(await newProject(), thief);
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FigmaFetchError);
    expect((err as FigmaFetchError).code).toBe('token_unreadable');
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(TOKEN);
  });
});

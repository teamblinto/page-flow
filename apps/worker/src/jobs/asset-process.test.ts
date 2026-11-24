// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database. Docker is mocked.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { assets, createDb, projects, user } from '@page-flow/db';
import { handleAssetProcess, sniffMime } from './asset-process.js';
import type { Ctx } from './run.js';

const fake = vi.hoisted(() => ({ runOneShot: vi.fn() }));
const assetsDir = await vi.hoisted(async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return mkdtemp(join(tmpdir(), 'pf-process-assets-'));
});
vi.mock('../sandbox/docker.js', () => fake);
vi.mock('../env.js', () => ({
  env: {
    INTAKE_IMAGE: 'page-flow-intake:test',
    ASSETS_HOST_DIR: '/host/assets',
    ASSETS_DIR: assetsDir,
  },
}));

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

describe('sniffMime', () => {
  it('names allowed types and rejects HTML', () => {
    expect(sniffMime(PNG)).toBe('image/png');
    expect(sniffMime(Buffer.from('%PDF-1.7'))).toBe('application/pdf');
    expect(sniffMime(Buffer.from('<html><script>alert(1)</script>'))).toBeNull();
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('handleAssetProcess', () => {
  const { db, pool } = createDb(url ?? '');
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const ctx = { db, boss: {}, log } as unknown as Ctx;
  const userId = randomUUID();

  async function newProject(withOutDir = true) {
    const [p] = await db
      .insert(projects)
      .values({
        slug: `a-${randomUUID().slice(0, 8)}`,
        name: 'A',
        ownerId: userId,
        kitVersion: '0.0.0',
      })
      .returning();
    if (withOutDir) await mkdir(path.join(assetsDir, 'processed', p!.id), { recursive: true });
    return p!.id;
  }

  async function asset(projectId: string, raw: Buffer | null, mime = 'image/png', ext = 'png') {
    const hash = sha(raw ?? Buffer.from(randomUUID()));
    const [a] = await db
      .insert(assets)
      .values({
        projectId,
        hash,
        size: raw?.length ?? 1,
        mime,
        filename: `f.${ext}`,
        path: `raw/${projectId}/${hash}.${ext}`,
      })
      .returning();
    if (raw) {
      const file = path.join(assetsDir, a!.path);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, raw);
    }
    return a!;
  }

  /** Stands in for the container: writes `bytes` to the processed folder and claims `claim`. */
  function container(
    projectId: string,
    bytes: Buffer,
    claim: Partial<{ hash: string; mime: string }> = {},
  ) {
    fake.runOneShot.mockImplementation(async () => {
      const hash = sha(bytes);
      await writeFile(
        path.join(assetsDir, 'processed', projectId, `${claim.hash ?? hash}.png`),
        bytes,
      );
      return {
        exitCode: 0,
        output: '',
        stdout: JSON.stringify({ hash, mime: 'image/png', width: 3, height: 2, ...claim }),
      };
    });
  }

  const row = async (id: string) => (await db.select().from(assets).where(eq(assets.id, id)))[0]!;

  beforeAll(async () => {
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
  });
  beforeEach(() => vi.clearAllMocks());
  afterAll(async () => {
    await pool.end();
    await rm(assetsDir, { recursive: true, force: true });
  });

  it('re-encodes an image in the intake container and marks it ready', async () => {
    const projectId = await newProject();
    const a = await asset(projectId, Buffer.concat([PNG, Buffer.from('<html>')]));
    container(projectId, PNG);

    await handleAssetProcess(ctx, { projectId, assetId: a.id });

    expect(fake.runOneShot.mock.calls[0]![0]).toMatchObject({
      projectId,
      image: 'page-flow-intake:test',
      cmd: ['process'],
      readOnlyBinds: [[`/host/assets/${a.path}`, '/in/source']],
      writableBind: [`/host/assets/processed/${projectId}`, '/out'],
    });
    expect(await row(a.id)).toMatchObject({
      status: 'ready',
      processedHash: sha(PNG),
      processedMime: 'image/png',
      hash: a.hash,
    });
    expect(JSON.stringify(log.info.mock.calls)).not.toMatch(/html/);
  });

  it('is a no-op on retry once settled', async () => {
    const projectId = await newProject();
    const a = await asset(projectId, PNG);
    container(projectId, PNG);
    await handleAssetProcess(ctx, { projectId, assetId: a.id });
    await handleAssetProcess(ctx, { projectId, assetId: a.id });
    expect(fake.runOneShot).toHaveBeenCalledTimes(1);
    expect((await row(a.id)).status).toBe('ready');
  });

  it.each([
    ['a hash mismatch', (p: string) => container(p, PNG, { hash: 'a'.repeat(64) })],
    // Hash matches but the bytes are HTML: never stored as an image, let alone text/html.
    ['output that is not the claimed type', (p: string) => container(p, Buffer.from('<html>'))],
    [
      'a container failure',
      () =>
        fake.runOneShot.mockResolvedValue({
          exitCode: 1,
          output: 'Secret Client Text',
          stdout: 'Secret',
        }),
    ],
    [
      'a timeout',
      () => fake.runOneShot.mockResolvedValue({ exitCode: 124, output: '', stdout: '' }),
    ],
    [
      'invalid output',
      () =>
        fake.runOneShot.mockResolvedValue({
          exitCode: 0,
          output: '',
          stdout: '{"mime":"text/html","note":"Secret Client Text"}',
        }),
    ],
  ])('marks the asset failed on %s', async (_, arrange) => {
    const projectId = await newProject();
    const a = await asset(projectId, PNG);
    arrange(projectId);
    await handleAssetProcess(ctx, { projectId, assetId: a.id });
    expect(await row(a.id)).toMatchObject({
      status: 'failed',
      processedHash: null,
      processedMime: null,
    });
    // Only fixed reasons and codes are logged, never container output.
    expect(JSON.stringify([log.info.mock.calls, log.warn.mock.calls])).not.toMatch(/Secret/);
  });

  it('fails without running a container when the raw file or processed folder is missing', async () => {
    const p1 = await newProject();
    const noRaw = await asset(p1, null);
    await handleAssetProcess(ctx, { projectId: p1, assetId: noRaw.id });
    const p2 = await newProject(false);
    const noOut = await asset(p2, PNG);
    await handleAssetProcess(ctx, { projectId: p2, assetId: noOut.id });
    expect(fake.runOneShot).not.toHaveBeenCalled();
    expect((await row(noRaw.id)).status).toBe('failed');
    expect((await row(noOut.id)).status).toBe('failed');
  });

  it('marks a PDF ready after a sniff, with no container and no processed hash', async () => {
    const projectId = await newProject();
    const pdf = await asset(projectId, Buffer.from('%PDF-1.7 x'), 'application/pdf', 'pdf');
    const fakePdf = await asset(projectId, Buffer.from('<html>'), 'application/pdf', 'pdf');
    await handleAssetProcess(ctx, { projectId, assetId: pdf.id });
    await handleAssetProcess(ctx, { projectId, assetId: fakePdf.id });
    expect(fake.runOneShot).not.toHaveBeenCalled();
    expect(await row(pdf.id)).toMatchObject({ status: 'ready', processedHash: null });
    expect((await row(fakePdf.id)).status).toBe('failed');
  });

  it("does not touch another project's asset", async () => {
    const projectId = await newProject();
    const foreign = await asset(await newProject(), PNG);
    await handleAssetProcess(ctx, { projectId, assetId: foreign.id });
    expect(fake.runOneShot).not.toHaveBeenCalled();
    expect((await row(foreign.id)).status).toBe('pending');
  });

  it('rejects a bad payload', async () => {
    await expect(handleAssetProcess(ctx, { projectId: 'x', assetId: 'y' })).rejects.toThrow();
  });
});

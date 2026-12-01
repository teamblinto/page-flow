// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database. Docker is mocked.
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { assets, createDb, projects, user } from '@page-flow/db';
import { parseUploads } from './intake-parse.js';
import type { Ctx } from './run.js';

const fake = vi.hoisted(() => ({ runOneShot: vi.fn() }));
const assetsDir = await vi.hoisted(async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return mkdtemp(join(tmpdir(), 'pf-parse-assets-'));
});
vi.mock('../sandbox/docker.js', () => fake);
vi.mock('../env.js', () => ({
  env: {
    INTAKE_IMAGE: 'page-flow-intake:test',
    ASSETS_HOST_DIR: '/host/assets',
    ASSETS_DIR: assetsDir,
  },
}));

const url = process.env.TEST_DATABASE_URL;
const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

describe.skipIf(!url)('parseUploads', () => {
  const { db, pool } = createDb(url ?? '');
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const ctx = { db, boss: {}, log } as unknown as Ctx;
  const userId = randomUUID();

  async function newProject() {
    const [p] = await db
      .insert(projects)
      .values({
        slug: `i-${randomUUID().slice(0, 8)}`,
        name: 'I',
        ownerId: userId,
        kitVersion: '0.0.0',
      })
      .returning();
    return p!.id;
  }

  async function asset(
    projectId: string,
    over: Partial<typeof assets.$inferInsert> = {},
    withFile = true,
  ) {
    const hash = randomUUID().replaceAll('-', '').repeat(2);
    const [a] = await db
      .insert(assets)
      .values({
        projectId,
        hash,
        size: 1,
        mime: PDF,
        filename: 'brief.pdf',
        path: `raw/${projectId}/${hash}.pdf`,
        status: 'ready',
        ...over,
      })
      .returning();
    if (withFile) {
      const file = path.join(assetsDir, a!.path);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, 'raw');
    }
    return a!;
  }

  const ok = (docs: unknown) => ({ exitCode: 0, output: '', stdout: JSON.stringify(docs) });

  beforeAll(async () => {
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
  });
  beforeEach(() => vi.clearAllMocks());
  afterAll(async () => {
    await pool.end();
    await rm(assetsDir, { recursive: true, force: true });
  });

  it('runs the intake image on read-only binds of the raw files and returns the parsed docs', async () => {
    const projectId = await newProject();
    const pdf = await asset(projectId);
    const docx = await asset(projectId, { mime: DOCX });
    const img = await asset(projectId, { mime: 'image/png' });
    const docs = [
      { assetId: pdf.id, kind: 'pdf', text: 'Hello PDF', truncated: false, meta: { pages: 1 } },
      { assetId: docx.id, kind: 'docx', text: 'Hello DOCX', truncated: false },
      { assetId: img.id, kind: 'image', text: '', truncated: false, meta: { width: 1, height: 1 } },
    ];
    fake.runOneShot.mockResolvedValue(ok(docs));

    expect(await parseUploads(ctx, { projectId, assetIds: [pdf.id, docx.id, img.id] })).toEqual(
      docs,
    );
    const [opts] = fake.runOneShot.mock.calls[0]!;
    expect(opts).toMatchObject({
      projectId,
      image: 'page-flow-intake:test',
      cmd: ['parse', `${pdf.id}:pdf`, `${docx.id}:docx`, `${img.id}:image`],
      readOnlyBinds: [
        [`/host/assets/${pdf.path}`, `/in/${pdf.id}`],
        [`/host/assets/${docx.path}`, `/in/${docx.id}`],
        [`/host/assets/${img.path}`, `/in/${img.id}`],
      ],
      maxStdoutBytes: 1024 ** 2,
    });
    expect(opts.timeoutMs).toBeGreaterThan(0);
    expect(opts.memoryBytes).toBeGreaterThan(0);
    // No document text in logs.
    expect(JSON.stringify(log.info.mock.calls)).not.toMatch(/Hello/);
  });

  it("refuses another project's asset before running anything", async () => {
    const projectId = await newProject();
    const foreign = await asset(await newProject());
    await expect(parseUploads(ctx, { projectId, assetIds: [foreign.id] })).rejects.toThrow(
      /not found in this project/,
    );
    expect(fake.runOneShot).not.toHaveBeenCalled();
  });

  it.each([
    ['a pending asset', { status: 'pending' as const }, /not ready/],
    ['a failed asset', { status: 'failed' as const }, /not ready/],
    ['an unsupported type', { mime: 'text/html' }, /cannot be parsed/],
  ])('refuses %s', async (_, over, error) => {
    const projectId = await newProject();
    const a = await asset(projectId, over);
    await expect(parseUploads(ctx, { projectId, assetIds: [a.id] })).rejects.toThrow(error);
    expect(fake.runOneShot).not.toHaveBeenCalled();
  });

  it('refuses a Figma image, which has no raw file (D29e)', async () => {
    const projectId = await newProject();
    const hash = 'a'.repeat(64);
    const a = await asset(
      projectId,
      {
        mime: 'image/png',
        source: 'figma',
        path: 'figma:AbCdEf012345/render',
        hash,
        processedHash: hash,
        processedMime: 'image/png',
      },
      false,
    );
    await expect(parseUploads(ctx, { projectId, assetIds: [a.id] })).rejects.toThrow(
      `Upload ${a.id} is a Figma image and cannot be parsed.`,
    );
    expect(fake.runOneShot).not.toHaveBeenCalled();
  });

  it('refuses a stored path outside its project raw folder', async () => {
    const projectId = await newProject();
    const a = await asset(projectId, { path: `raw/${projectId}/../../etc/passwd` }, false);
    await expect(parseUploads(ctx, { projectId, assetIds: [a.id] })).rejects.toThrow(
      /invalid path/,
    );
    expect(fake.runOneShot).not.toHaveBeenCalled();
  });

  it('refuses an upload whose raw file is missing, so Docker never binds a missing path', async () => {
    const projectId = await newProject();
    const a = await asset(projectId, {}, false);
    await expect(parseUploads(ctx, { projectId, assetIds: [a.id] })).rejects.toThrow(
      /no stored file/,
    );
    expect(fake.runOneShot).not.toHaveBeenCalled();
  });

  it('rejects bad input', async () => {
    await expect(parseUploads(ctx, { projectId: 'x', assetIds: [] })).rejects.toThrow();
    expect(fake.runOneShot).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a non-zero exit',
      { exitCode: 1, output: 'could not read pdf: Secret Client Text', stdout: '' },
      /exit 1/,
    ],
    [
      'a timeout',
      { exitCode: 124, output: 'Secret Client Text\n[timed out after 1 ms]', stdout: '' },
      /timed out/,
    ],
    ['oversize output', { exitCode: 137, output: '', stdout: null }, /larger than 1 MB/],
    [
      'invalid JSON',
      { exitCode: 0, output: '', stdout: '[{"text":"Secret Client Text"' },
      /invalid parse output/,
    ],
    [
      'the wrong shape',
      { exitCode: 0, output: '', stdout: '[{"assetId":"x","text":"Secret Client Text"}]' },
      /invalid parse output/,
    ],
  ])('fails with a fixed message for %s, without document text', async (_, result, error) => {
    const projectId = await newProject();
    const a = await asset(projectId);
    fake.runOneShot.mockResolvedValue(result);
    const err = await parseUploads(ctx, { projectId, assetIds: [a.id] }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(error);
    expect((err as Error).message).not.toMatch(/Secret/);
    expect(JSON.stringify([log.info.mock.calls, log.warn.mock.calls])).not.toMatch(/Secret/);
  });

  it('rejects output for an asset that was not asked for', async () => {
    const projectId = await newProject();
    const a = await asset(projectId);
    fake.runOneShot.mockResolvedValue(
      ok([{ assetId: randomUUID(), kind: 'pdf', text: '', truncated: false }]),
    );
    await expect(parseUploads(ctx, { projectId, assetIds: [a.id] })).rejects.toThrow(
      /invalid parse output/,
    );
  });
});

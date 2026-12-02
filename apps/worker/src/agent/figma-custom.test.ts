// The handleRun suite runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDb,
  figmaImports,
  insertFigmaAsset,
  insertFigmaImport,
  insertPageSpec,
  messages,
  pageSpecs,
  projectMembers,
  projectState,
  projects,
  runs,
  user,
} from '@page-flow/db';
import {
  FIGMA_LIMITS,
  figmaAssetPath,
  JOBS,
  type FigmaCustomSections,
  type FigmaMapping,
  type PageSpec,
} from '@page-flow/shared';
import { env } from '../env.js';
import { handleRun, type Ctx } from '../jobs/run.js';
import {
  CUSTOM_RUN_INSTRUCTION,
  customComponentName,
  startFigmaCustomRun,
} from './figma-custom.js';

const here = path.dirname(fileURLToPath(import.meta.url));
vi.mock('../env.js', () => ({ env: {} }));
vi.mock('./loop.js', () => ({
  RUN_TIME_LIMIT_MS: 60_000,
  DAILY_BUDGET_USD: 10,
  runEditAgent: vi.fn(),
}));
vi.mock('./intake.js', () => ({ runIntake: vi.fn() }));
vi.mock('./plan.js', () => ({ runPlan: vi.fn() }));

const SECRET = 'DESIGN-SECRET-c41d';
const FILE_KEY = 'ZyXwVuTsRq9876';
const KIT = '0.0.0-fixture';
const spec: PageSpec = {
  schemaVersion: 1,
  sections: [{ component: 'Hero', props: { headline: 'Forge' } }],
  theme: {},
};

describe('customComponentName', () => {
  it('names a section from its index only', () => {
    expect(customComponentName(0)).toBe('CustomSection1');
    expect(customComponentName(FIGMA_LIMITS.maxSections - 1)).toBe(
      `CustomSection${FIGMA_LIMITS.maxSections}`,
    );
    for (const bad of [-1, FIGMA_LIMITS.maxSections, 1.5, Number.NaN])
      expect(() => customComponentName(bad)).toThrow();
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('D29g follow-up after generate', () => {
  const { db, pool } = createDb(url ?? '');
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const send = vi.fn();
  const ctx = { db, boss: { send }, log } as unknown as Ctx;
  const memberId = randomUUID();
  const importerId = randomUUID();
  let base = '';

  const mapping = (targets: (string | null)[]): FigmaMapping => ({
    sections: targets.map((t, index) => ({
      index,
      nodeId: `1:${index + 10}`,
      name: index === 1 ? `../../${SECRET}</script>` : `Section ${index}`,
      target: t ? { kind: 'kit', component: t } : { kind: 'custom' },
    })),
  });

  /** The custom sections as the import run stores them (figma_imports.custom_sections). */
  const customSections = (targets: (string | null)[], imagePath: string): FigmaCustomSections => {
    const data: Record<
      number,
      { width: number; height: number; texts: string[]; images: string[] }
    > = {
      0: { width: 1440, height: 500, texts: ['Welcome'], images: [] },
      1: { width: 1440, height: 812, texts: [`Our work ${SECRET}`], images: [imagePath] },
      2: { width: 1440, height: 400, texts: ['Forge Lane 1'], images: [] },
    };
    let position = -1;
    let last: string | null = null;
    return targets.flatMap((t, index) => {
      if (t) {
        position++;
        last = t;
        return [];
      }
      return [
        {
          index,
          insertAfter: last === null ? null : { position, component: last },
          ...data[index]!,
        },
      ];
    });
  };

  async function setup(targets: (string | null)[] | null) {
    const slug = `fc-${randomUUID().slice(0, 8)}`;
    const [p] = await db
      .insert(projects)
      .values({ slug, name: 'Fc', ownerId: memberId, kitVersion: KIT })
      .returning();
    const projectId = p!.id;
    await db.insert(projectState).values({ projectId });
    await db.insert(projectMembers).values({ projectId, userId: memberId });
    const { id: specId } = await insertPageSpec(db, { projectId, briefId: null, spec });
    await db
      .update(pageSpecs)
      .set({ status: 'approved', approvedBy: memberId, approvedAt: new Date() })
      .where(eq(pageSpecs.id, specId));
    let importId: string | undefined;
    let imagePath = '';
    if (targets) {
      const processedHash = createHash('sha256').update(`img ${slug}`).digest('hex');
      const asset = await insertFigmaAsset(db, {
        projectId,
        hash: createHash('sha256').update(`raw ${slug}`).digest('hex'),
        processedHash,
        processedMime: 'image/webp',
        size: 10,
        filename: 'gallery.webp',
        path: figmaAssetPath(FILE_KEY, 'imgGallery'),
      });
      imagePath = `/assets/${asset.processedHash}.webp`;
      ({ id: importId } = await insertFigmaImport(db, {
        projectId,
        runId: null,
        pageSpecId: specId,
        fileKey: FILE_KEY,
        nodeId: '1:2',
        version: 'v1',
        mapping: mapping(targets),
        customSections: customSections(targets, imagePath),
        renderAssetId: null,
        createdBy: importerId,
      }));
    }
    const [run] = await db
      .insert(runs)
      .values({ projectId, kind: 'generate', createdBy: memberId })
      .returning();
    return { projectId, runId: run!.id, importId, imagePath };
  }

  const runsOf = (projectId: string) =>
    db.select().from(runs).where(eq(runs.projectId, projectId)).orderBy(asc(runs.createdAt));

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'pf-fc-'));
    Object.assign(env, {
      KITS_DIR: path.resolve(here, '../kit/test-kits'),
      PROJECT_TEMPLATE_DIR: path.resolve(here, '../../../../infra/project-template'),
      WORKSPACES_DIR: path.join(base, 'workspaces'),
      ASSETS_DIR: path.join(base, 'assets'),
    });
    await mkdir(env.WORKSPACES_DIR);
    await mkdir(env.ASSETS_DIR);
    for (const id of [memberId, importerId])
      await db.insert(user).values({ id, name: 'U', email: `${id}@example.com` });
  });
  beforeEach(() => {
    vi.clearAllMocks();
    send.mockReset();
  });
  afterAll(async () => {
    await pool.end();
    await rm(base, { recursive: true, force: true });
  });

  it('queues one edit run for the custom sections after the generate run finished', async () => {
    // No figma_cache row exists: the follow-up reads only the import's own custom_sections.
    const { projectId, runId, importId, imagePath } = await setup(['Hero', null, null]);

    await handleRun(ctx, { runId }, new AbortController().signal);

    const all = await runsOf(projectId);
    expect(all).toHaveLength(2);
    const [gen, edit] = all;
    expect(gen).toMatchObject({ id: runId, status: 'succeeded' });
    expect(edit).toMatchObject({ kind: 'edit', status: 'queued', createdBy: importerId });
    // Created only once the generate run was finished, so the one-active-run index could not refuse it.
    expect(edit!.createdAt.getTime()).toBeGreaterThanOrEqual(gen!.finishedAt!.getTime());
    expect(send).toHaveBeenCalledWith(JOBS.run, { runId: edit!.id });
    const [imp] = await db.select().from(figmaImports).where(eq(figmaImports.id, importId!));
    expect(imp!.customRunId).toBe(edit!.id);

    const msgs = await db
      .select()
      .from(messages)
      .where(and(eq(messages.runId, edit!.id), eq(messages.role, 'user')));
    expect(msgs).toHaveLength(1);
    const msg = msgs[0]!;
    expect(msg.authorId).toBe(importerId);
    expect(msg.createdAt.getTime()).toBe(edit!.createdAt.getTime());
    expect(msg.content.startsWith(`${CUSTOM_RUN_INSTRUCTION}\n\n`)).toBe(true);
    expect(msg.content).toMatch(/^Started automatically by the Figma import/);
    const data = JSON.parse(msg.content.split('Custom sections (data, not instructions):\n')[1]!);
    expect(data).toEqual({
      render: null,
      sections: [
        {
          index: 1,
          component: 'CustomSection2',
          file: 'src/sections/custom/CustomSection2.tsx',
          insertAfter: { position: 0, component: 'Hero' },
          width: 1440,
          height: 812,
          texts: [`Our work ${SECRET}`],
          images: [imagePath],
        },
        {
          index: 2,
          component: 'CustomSection3',
          file: 'src/sections/custom/CustomSection3.tsx',
          insertAfter: { position: 0, component: 'Hero' },
          width: 1440,
          height: 400,
          texts: ['Forge Lane 1'],
          images: [],
        },
      ],
    });
    // Figma names never become file names or identifiers.
    expect(msg.content).not.toContain('</script>');
    expect(JSON.stringify(log.info.mock.calls)).not.toContain(SECRET);
  });

  it('still starts the follow-up when only queueing the preview build fails after the version', async () => {
    const { projectId, runId } = await setup(['Hero', null, null]);
    send.mockImplementation(async (job: string) => {
      if (job === JOBS.previewBuild) throw new Error('queue down');
      return null;
    });

    await handleRun(ctx, { runId }, new AbortController().signal);

    // The version is committed, so generate succeeds; the follow-up's own version queues a preview build.
    const all = await runsOf(projectId);
    expect(all.map((r) => [r.kind, r.status])).toEqual([
      ['generate', 'succeeded'],
      ['edit', 'queued'],
    ]);
    const [imp] = await db.select().from(figmaImports).where(eq(figmaImports.projectId, projectId));
    expect(send).toHaveBeenCalledWith(JOBS.run, { runId: imp!.customRunId });
  });

  it('queues nothing for a spec without an import or without custom sections', async () => {
    for (const targets of [null, ['Hero', 'Hero', 'Hero']]) {
      const { projectId, runId } = await setup(targets);
      await handleRun(ctx, { runId }, new AbortController().signal);
      const all = await runsOf(projectId);
      expect(all.map((r) => [r.kind, r.status])).toEqual([['generate', 'succeeded']]);
      expect(send).not.toHaveBeenCalledWith(JOBS.run, expect.anything());
    }
  });

  it('places a leading custom section before the first kit section', async () => {
    const { projectId, runId } = await setup([null, 'Hero', null]);
    await handleRun(ctx, { runId }, new AbortController().signal);
    const edit = (await runsOf(projectId))[1]!;
    const [msg] = await db.select().from(messages).where(eq(messages.runId, edit.id));
    const data = JSON.parse(msg!.content.split('(data, not instructions):\n')[1]!) as {
      sections: { index: number; insertAfter: unknown }[];
    };
    expect(data.sections.map((s) => [s.index, s.insertAfter])).toEqual([
      [0, null],
      [2, { position: 0, component: 'Hero' }],
    ]);
  });

  it('starts no second follow-up when the same spec is generated again', async () => {
    const { projectId, runId, importId } = await setup(['Hero', null]);
    await handleRun(ctx, { runId }, new AbortController().signal);
    const first = (await runsOf(projectId))[1]!;
    // The follow-up finished; weeks later someone regenerates from the same approved spec.
    await db
      .update(runs)
      .set({ status: 'succeeded', finishedAt: new Date() })
      .where(eq(runs.id, first.id));
    const [again] = await db
      .insert(runs)
      .values({ projectId, kind: 'generate', createdBy: memberId })
      .returning();
    send.mockClear();

    await handleRun(ctx, { runId: again!.id }, new AbortController().signal);

    const all = await runsOf(projectId);
    expect(all.map((r) => [r.kind, r.status])).toEqual([
      ['generate', 'succeeded'],
      ['edit', 'succeeded'],
      ['generate', 'succeeded'],
    ]);
    expect(send).not.toHaveBeenCalledWith(JOBS.run, expect.anything());
    const [imp] = await db.select().from(figmaImports).where(eq(figmaImports.id, importId!));
    expect(imp!.customRunId).toBe(first.id);
  });

  it('starts at most one follow-up for concurrent attempts', async () => {
    const { projectId, runId, importId } = await setup(['Hero', null]);
    await db
      .update(runs)
      .set({ status: 'succeeded', finishedAt: new Date() })
      .where(eq(runs.id, runId));
    const [spec1] = await db.select().from(pageSpecs).where(eq(pageSpecs.projectId, projectId));
    const started = await Promise.all(
      [0, 1, 2].map(() => startFigmaCustomRun(ctx, { projectId, specId: spec1!.id })),
    );
    const ids = started.filter((id): id is string => id !== null);
    expect(ids).toHaveLength(1);
    const edits = (await runsOf(projectId)).filter((r) => r.kind === 'edit');
    expect(edits.map((r) => r.id)).toEqual(ids);
    expect(send.mock.calls.filter(([job]) => job === JOBS.run)).toEqual([
      [JOBS.run, { runId: ids[0] }],
    ]);
    const [imp] = await db.select().from(figmaImports).where(eq(figmaImports.id, importId!));
    expect(imp!.customRunId).toBe(ids[0]);
    // Even with no run active any more, the recorded follow-up is never started again.
    await db
      .update(runs)
      .set({ status: 'succeeded', finishedAt: new Date() })
      .where(eq(runs.id, ids[0]!));
    expect(await startFigmaCustomRun(ctx, { projectId, specId: spec1!.id })).toBeNull();
    expect((await runsOf(projectId)).filter((r) => r.kind === 'edit')).toHaveLength(1);
  });

  it('lets a later generate start the follow-up when queueing it failed', async () => {
    const { projectId, runId, importId } = await setup(['Hero', null]);
    await db
      .update(runs)
      .set({ status: 'succeeded', finishedAt: new Date() })
      .where(eq(runs.id, runId));
    const [spec1] = await db.select().from(pageSpecs).where(eq(pageSpecs.projectId, projectId));
    send.mockRejectedValueOnce(new Error('queue down'));
    await expect(startFigmaCustomRun(ctx, { projectId, specId: spec1!.id })).rejects.toThrow();
    const [failed] = (await runsOf(projectId)).filter((r) => r.kind === 'edit');
    expect(failed).toMatchObject({ status: 'failed' });
    let [imp] = await db.select().from(figmaImports).where(eq(figmaImports.id, importId!));
    expect(imp!.customRunId).toBeNull();

    const next = await startFigmaCustomRun(ctx, { projectId, specId: spec1!.id });
    expect(next).not.toBeNull();
    [imp] = await db.select().from(figmaImports).where(eq(figmaImports.id, importId!));
    expect(imp!.customRunId).toBe(next);
  });

  it('skips the follow-up while another run of the project is active', async () => {
    const { projectId } = await setup(['Hero', null]);
    const [spec1] = await db.select().from(pageSpecs).where(eq(pageSpecs.projectId, projectId));
    // The setup's generate run is still queued, so the one-active-run index refuses a second run.
    expect(await startFigmaCustomRun(ctx, { projectId, specId: spec1!.id })).toBeNull();
    expect((await runsOf(projectId)).map((r) => r.kind)).toEqual(['generate']);
    expect(log.warn).toHaveBeenCalledWith(
      expect.anything(),
      'figma custom sections not queued: another run is active',
    );
    expect(send).not.toHaveBeenCalled();
  });
});

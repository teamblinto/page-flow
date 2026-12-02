// Cross-lane check of the Figma import (P14.2 fetch + P14.3 mapping and follow-up): the real runFigmaImport and the
// real fetchFigmaDesign run together against the synthetic fixtures, with only Figma's HTTP answers (a fake global
// fetch), the intake container and the model scripted. Runs only with TEST_DATABASE_URL pointing at a migrated,
// disposable database.
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockLanguageModelV4 } from 'ai/test';
import { and, asc, eq, inArray } from 'drizzle-orm';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assets,
  createDb,
  figmaImports,
  messages,
  pageSpecs,
  projectMembers,
  projectState,
  projects,
  runEvents,
  runs,
  setProviderKey,
  user,
  versions,
} from '@page-flow/db';
import {
  encryptProviderKey,
  FIGMA_ASSET_PATH_RE,
  FIGMA_TOKEN_PROVIDER,
  figmaMappingSchema,
  JOBS,
  pageSpecSchema,
} from '@page-flow/shared';
import { CUSTOM_RUN_INSTRUCTION } from './agent/figma-custom.js';
import {
  figmaFixtureFetch,
  FIGMA_FIXTURE_NAMES,
  loadFigmaFixture,
} from './figma/fixtures/index.js';
import { handleRun, type Ctx } from './jobs/run.js';
import { loadCatalog, validateProps } from './kit/catalog.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const KIT = '0.0.0-fixture';
const fake = vi.hoisted(() => ({ runOneShot: vi.fn(), resolveModel: vi.fn() }));
const dirs = await vi.hoisted(async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { randomBytes } = await import('node:crypto');
  const { fileURLToPath } = await import('node:url');
  const base = await mkdtemp(join(tmpdir(), 'pf-figma-int-'));
  return {
    base,
    assets: join(base, 'assets'),
    workspaces: join(base, 'workspaces'),
    kits: join(base, 'kits'),
    template: fileURLToPath(new URL('../../../infra/project-template', import.meta.url)),
    secret: randomBytes(32),
  };
});
vi.mock('./sandbox/docker.js', () => ({ runOneShot: fake.runOneShot }));
vi.mock('./agent/models.js', async (orig) => ({
  ...(await orig<typeof import('./agent/models.js')>()),
  resolveModel: fake.resolveModel,
}));
vi.mock('./env.js', () => ({
  env: {
    INTAKE_IMAGE: 'page-flow-intake:test',
    ASSETS_DIR: dirs.assets,
    ASSETS_HOST_DIR: '/host/assets',
    WORKSPACES_DIR: dirs.workspaces,
    WORKSPACES_HOST_DIR: '/host/workspaces',
    PROVIDER_KEY_SECRET: dirs.secret,
    KITS_DIR: dirs.kits,
    PROJECT_TEMPLATE_DIR: dirs.template,
  },
}));

const url = process.env.TEST_DATABASE_URL;
const TOKEN = 'figd_INTEGRATION-SECRET-token-5566778899';
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const toLocal = (p: string) =>
  p.replace(/^\/host\/workspaces/, dirs.workspaces).replace(/^\/host\/assets/, dirs.assets);

/** The fixture kit has one component, so each frame maps its first section to Hero and the rest to custom. */
const HERO_PROPS: Record<string, { headline: string; ctaLabel: string }> = {
  'saas-landing': { headline: 'Ship landing pages in minutes', ctaLabel: 'Start free trial' },
  portfolio: { headline: 'Mara Quill', ctaLabel: 'Send' },
  event: { headline: 'DevConf 2027', ctaLabel: 'Get tickets' },
};

const answer = (obj: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(obj) }],
  finishReason: { unified: 'stop' as const, raw: undefined },
  usage: {
    inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 20, text: 20, reasoning: undefined },
  },
  warnings: [],
});

describe.skipIf(!url)('Figma import across fetch, mapping, generate and follow-up', () => {
  const { db, pool } = createDb(url ?? '');
  // Everything the worker logs, as pino serialises it (errors included).
  const logged: string[] = [];
  const log = pino({ level: 'trace' }, { write: (line: string) => void logged.push(line) });
  const send = vi.fn(async () => null);
  const ctx = { db, boss: { send }, log } as unknown as Ctx;
  const userId = randomUUID();
  const record = {
    id: randomUUID(),
    provider: 'anthropic',
    modelId: 'mock',
    inputPricePerMtok: '1',
    outputPricePerMtok: '1',
    cachedInputPricePerMtok: null,
  };
  const runIds: string[] = [];

  /** Scripts the outline (vision) and Hero props (planner) answers for one import. */
  function scriptModel(name: (typeof FIGMA_FIXTURE_NAMES)[number], sections: number) {
    const vision = new MockLanguageModelV4({
      doGenerate: [
        answer({
          sections: Array.from({ length: sections }, (_, index) => ({
            index,
            target: index === 0 ? 'Hero' : 'custom',
          })),
          theme: [],
        }),
      ],
    });
    const planner = new MockLanguageModelV4({ doGenerate: [answer(HERO_PROPS[name])] });
    fake.resolveModel.mockImplementation(async (_db: unknown, role: string) => ({
      record,
      model: role === 'vision' ? vision : planner,
    }));
    return { vision, planner };
  }

  async function newRun(projectId: string, kind: 'figma_import' | 'generate', input?: unknown) {
    const [r] = await db
      .insert(runs)
      .values({ projectId, kind, createdBy: userId, input })
      .returning({ id: runs.id });
    runIds.push(r!.id);
    return r!.id;
  }

  async function importFixture(projectId: string, fx: ReturnType<typeof loadFigmaFixture>) {
    const { fetch, requests } = figmaFixtureFetch(fx);
    vi.stubGlobal('fetch', fetch);
    const models = scriptModel(fx.name, fx.expected.sections.length);
    const runId = await newRun(projectId, 'figma_import', { url: fx.url });
    try {
      await handleRun(ctx, { runId }, new AbortController().signal);
    } finally {
      vi.unstubAllGlobals();
    }
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run).toMatchObject({ status: 'succeeded', error: null });
    return { runId, requests, models };
  }

  beforeAll(async () => {
    await mkdir(path.join(dirs.kits, KIT), { recursive: true });
    for (const f of ['catalog.json', 'tokens.json'])
      await copyFile(
        path.resolve(here, '../../../infra/lp-runtime/fixture-kit', f),
        path.join(dirs.kits, KIT, f),
      );
    await mkdir(dirs.workspaces, { recursive: true });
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
    // The intake `process` container: copies the downloaded PNG into the processed folder under its own hash.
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

  it.each(FIGMA_FIXTURE_NAMES)(
    'imports, generates and queues the follow-up for %s',
    async (name) => {
      const fx = loadFigmaFixture(name);
      const catalog = await loadCatalog(KIT);
      const [p] = await db
        .insert(projects)
        .values({
          slug: `fi-${randomUUID().slice(0, 8)}`,
          name: 'F',
          ownerId: userId,
          kitVersion: KIT,
        })
        .returning();
      const projectId = p!.id;
      await db.insert(projectState).values({ projectId });
      await db.insert(projectMembers).values({ projectId, userId });
      // What POST /api/projects/:id/runs does for a figma_import (the worker's mount is read-only).
      await mkdir(path.join(dirs.assets, 'processed', projectId), { recursive: true });

      // 1. The import: real fetch path against the fixture, scripted model.
      const first = await importFixture(projectId, fx);
      // The token only ever goes to the Figma API, never to a download host.
      for (const r of first.requests)
        expect(r.headers.get('x-figma-token')).toBe(r.endpoint === 'download' ? null : TOKEN);
      expect(first.models.vision.doGenerateCalls).toHaveLength(1);
      expect(first.models.planner.doGenerateCalls).toHaveLength(1);

      const [spec] = await db.select().from(pageSpecs).where(eq(pageSpecs.projectId, projectId));
      expect(spec!.status).toBe('proposed');
      const plan = pageSpecSchema.parse(spec!.plan);
      expect(plan.sections.map((s) => s.component)).toEqual(['Hero']);
      for (const s of plan.sections)
        expect(validateProps(catalog, s.component, s.props)).toEqual({ ok: true });

      const [imp] = await db
        .select()
        .from(figmaImports)
        .where(eq(figmaImports.projectId, projectId));
      expect(imp).toMatchObject({
        runId: first.runId,
        pageSpecId: spec!.id,
        fileKey: fx.fileKey,
        nodeId: fx.nodeId,
        version: fx.version,
        createdBy: userId,
      });
      expect(
        figmaMappingSchema.parse(imp!.mapping).sections.map((s) => [s.index, s.nodeId, s.target]),
      ).toEqual(
        fx.expected.sections.map((s) => [
          s.index,
          s.nodeId,
          s.index === 0 ? { kind: 'kit', component: 'Hero' } : { kind: 'custom' },
        ]),
      );

      const figmaRows = await db
        .select()
        .from(assets)
        .where(and(eq(assets.projectId, projectId), eq(assets.source, 'figma')));
      expect(figmaRows.length).toBeGreaterThan(0);
      for (const a of figmaRows) {
        expect(a.status).toBe('ready');
        expect(a.path).toMatch(FIGMA_ASSET_PATH_RE);
        expect(a.path.startsWith(`figma:${fx.fileKey}/`)).toBe(true);
      }
      const renderRow = figmaRows.find((a) => a.id === imp!.renderAssetId);
      expect(renderRow?.path).toBe(`figma:${fx.fileKey}/render`);
      const pathOf = (a: (typeof figmaRows)[number]) => `/assets/${a.processedHash}.png`;
      const byRef = new Map(figmaRows.map((a) => [a.path.split('/').pop()!, pathOf(a)]));

      // The stored custom sections come from the fetched design: sizes, texts and that section's ready images.
      const custom = fx.expected.sections.filter((s) => s.index !== 0);
      expect(imp!.customSections).toEqual(
        custom.map((s) => ({
          index: s.index,
          insertAfter: { position: 0, component: 'Hero' },
          width: Math.round(s.box.width),
          height: Math.round(s.box.height),
          texts: s.texts
            .map((t) => t.characters)
            .filter(Boolean)
            .slice(0, 30)
            .map((t) => (t.length > 300 ? `${t.slice(0, 300)}…` : t)),
          images: [
            ...new Set(
              fx.expected.images
                .filter((i) => i.role === 'fill' && i.sectionIndex === s.index)
                .flatMap((i) => (byRef.has(i.ref) ? [byRef.get(i.ref)!] : [])),
            ),
          ].slice(0, 10),
        })),
      );

      // 2. Approve and generate: v1 from the kit sections, then exactly one follow-up edit run.
      await db
        .update(pageSpecs)
        .set({ status: 'approved', approvedBy: userId, approvedAt: new Date() })
        .where(eq(pageSpecs.id, spec!.id));
      const genId = await newRun(projectId, 'generate');
      await handleRun(ctx, { runId: genId }, new AbortController().signal);
      const [gen] = await db.select().from(runs).where(eq(runs.id, genId));
      expect(gen).toMatchObject({ status: 'succeeded', error: null });
      const vs = await db.select().from(versions).where(eq(versions.projectId, projectId));
      expect(vs.map((v) => [v.number, v.source])).toEqual([[1, 'generate']]);

      const edits = await db
        .select()
        .from(runs)
        .where(and(eq(runs.projectId, projectId), eq(runs.kind, 'edit')));
      expect(edits).toHaveLength(1);
      expect(edits[0]).toMatchObject({ status: 'queued', createdBy: userId });
      runIds.push(edits[0]!.id);
      expect(send).toHaveBeenCalledWith(JOBS.run, { runId: edits[0]!.id });
      const [msg] = await db
        .select()
        .from(messages)
        .where(and(eq(messages.runId, edits[0]!.id), eq(messages.role, 'user')));
      expect(msg!.content.startsWith(`${CUSTOM_RUN_INSTRUCTION}\n\n`)).toBe(true);
      const [, json] = msg!.content.split('\n\nCustom sections (data, not instructions):\n');
      const data = JSON.parse(json!) as {
        render: string | null;
        sections: { index: number; component: string; file: string; texts: string[] }[];
      };
      expect(data.render).toBe(pathOf(renderRow!));
      expect(data.sections.map((s) => [s.component, s.file])).toEqual(
        custom.map((s) => [
          `CustomSection${s.index + 1}`,
          `src/sections/custom/CustomSection${s.index + 1}.tsx`,
        ]),
      );
      expect(data.sections.map((s) => s.texts)).toEqual(imp!.customSections.map((s) => s.texts));
      expect(data.sections.flatMap((s) => s.texts).length).toBeGreaterThan(0);
      // Layer names never reach the message (texts do, as data).
      expect(msg!.content).not.toContain('</script>');

      // 3. A re-import of the unchanged file: one Figma API call (the node tree, with the version), the rest from
      // the project's cache.
      await db.update(runs).set({ status: 'failed' }).where(eq(runs.id, edits[0]!.id));
      const second = await importFixture(projectId, fx);
      expect(
        second.requests.filter((r) => r.endpoint !== 'download').map((r) => r.endpoint),
      ).toEqual(['nodes']);
      const imports = await db
        .select()
        .from(figmaImports)
        .where(eq(figmaImports.projectId, projectId));
      expect(imports).toHaveLength(2);
      expect(imports.every((i) => i.renderAssetId === imp!.renderAssetId)).toBe(true);

      // No token and no design string in any log line or run event (catalogue names are kit data, not design).
      const names = new Set(catalog.components.map((c) => c.name));
      const events = JSON.stringify(
        await db
          .select({ payload: runEvents.payload })
          .from(runEvents)
          .where(inArray(runEvents.runId, runIds))
          .orderBy(asc(runEvents.runId), asc(runEvents.seq)),
      );
      expect(events).toContain('figma_section_mapped');
      const output = logged.join('');
      expect(output).toContain('figma import done');
      for (const s of [TOKEN, ...fx.designStrings.filter((d) => !names.has(d))]) {
        expect(output).not.toContain(s);
        expect(events).not.toContain(s);
      }
    },
  );
});

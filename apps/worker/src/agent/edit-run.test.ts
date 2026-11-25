// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database. The model is mocked.
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDb,
  createVersion,
  messages,
  projectMembers,
  projectState,
  projects,
  readVersionFiles,
  runEvents,
  runs,
  user,
  versions,
} from '@page-flow/db';
import { env } from '../env.js';
import { handleRun, type Ctx } from '../jobs/run.js';
import { resetWorkspace } from '../workspace/materialize.js';
import { MAX_STEPS } from './loop.js';

const fake = vi.hoisted(() => ({ resolveModel: vi.fn(), runChecks: vi.fn() }));
vi.mock('../env.js', () => ({ env: {} }));
vi.mock('../jobs/intake-parse.js', () => ({ parseUploads: vi.fn() }));
vi.mock('../sandbox/checks.js', () => ({ runChecks: fake.runChecks }));
vi.mock('./models.js', async (orig) => ({
  ...(await orig<typeof import('./models.js')>()),
  resolveModel: fake.resolveModel,
}));

const url = process.env.TEST_DATABASE_URL;
const KIT = '0.0.0-edit';
const catalog = {
  kitVersion: KIT,
  components: [
    {
      name: 'Hero',
      whenToUse: 'Top of the page.',
      propsSchema: {
        type: 'object',
        properties: { headline: { type: 'string', maxLength: 80 } },
        required: ['headline'],
        additionalProperties: false,
      },
      exampleProps: { headline: 'Spring sale' },
    },
  ],
};
const APP = `import { Hero } from '@page-flow/lp-kit';

export default function App() {
  return (
    <>
      <Hero headline={'Spring sale'} />
    </>
  );
}
`;
const FAQ = `export function Faq({ title }: { title: string }) {
  return <section>{title}</section>;
}
`;
const record = {
  id: randomUUID(),
  provider: 'anthropic',
  modelId: 'mock',
  inputPricePerMtok: '1',
  outputPricePerMtok: '1',
  cachedInputPricePerMtok: null,
};
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

let callId = 0;
/** One model step that calls the given tools. */
const step = (...calls: [string, unknown][]) => ({
  stream: convertArrayToReadableStream([
    { type: 'stream-start' as const, warnings: [] },
    ...calls.map(([toolName, input]) => ({
      type: 'tool-call' as const,
      toolCallId: `call-${++callId}`,
      toolName,
      input: JSON.stringify(input),
    })),
    {
      type: 'finish' as const,
      finishReason: { unified: 'tool-calls' as const, raw: undefined },
      usage,
    },
  ]),
});

describe.skipIf(!url)('edit run', () => {
  const { db, pool } = createDb(url ?? '');
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const ctx = { db, boss: { send: vi.fn() }, log } as unknown as Ctx;
  const userId = randomUUID();
  let base = '';

  async function setup(request: string) {
    const slug = `e-${randomUUID().slice(0, 8)}`;
    const [p] = await db
      .insert(projects)
      .values({ slug, name: 'Edit', ownerId: userId, kitVersion: KIT })
      .returning();
    const projectId = p!.id;
    await db.insert(projectState).values({ projectId });
    await db.insert(projectMembers).values({ projectId, userId });
    await createVersion(db, {
      projectId,
      files: new Map([
        ['src/App.tsx', APP],
        ['src/theme.css', '@theme {\n  --color-primary: #0a84ff;\n}\n'],
      ]),
      source: 'ai_run',
      summary: 'base',
      authorId: null,
    });
    await resetWorkspace(ctx, { projectId, slug });
    await db
      .insert(messages)
      .values({ projectId, role: 'user', content: request, authorId: userId });
    const [run] = await db
      .insert(runs)
      .values({ projectId, kind: 'edit', createdBy: userId })
      .returning();
    return { projectId, runId: run!.id, root: path.join(env.WORKSPACES_DIR, slug) };
  }

  async function outcome(projectId: string, runId: string) {
    const [r] = await db.select().from(runs).where(eq(runs.id, runId));
    const vs = await db
      .select()
      .from(versions)
      .where(eq(versions.projectId, projectId))
      .orderBy(asc(versions.number));
    const events = await db
      .select({ payload: runEvents.payload })
      .from(runEvents)
      .where(eq(runEvents.runId, runId))
      .orderBy(asc(runEvents.seq));
    const payloads = events.map((e) => e.payload as { type: string; name?: string });
    return {
      run: r!,
      versions: vs,
      toolCalls: payloads.filter((e) => e.type === 'tool_call').map((e) => e.name),
      payloads,
    };
  }

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'pf-edit-'));
    await mkdir(path.join(base, KIT));
    await writeFile(path.join(base, KIT, 'catalog.json'), JSON.stringify(catalog));
    Object.assign(env, {
      KITS_DIR: base,
      WORKSPACES_DIR: path.join(base, 'workspaces'),
      ASSETS_DIR: path.join(base, 'assets'),
    });
    await mkdir(env.WORKSPACES_DIR);
    await mkdir(env.ASSETS_DIR);
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
  });
  beforeEach(() => vi.clearAllMocks());
  afterAll(async () => {
    await pool.end();
    await rm(base, { recursive: true, force: true });
  });

  it('changes the hero headline through update_props, without run_checks, as one version', async () => {
    const model = new MockLanguageModelV4({
      doStream: [
        step(['update_props', { index: 0, component: 'Hero', set: { headline: 'Autumn sale' } }]),
        step(['finish', { summary: 'Changed the hero headline.' }]),
      ],
    });
    fake.resolveModel.mockResolvedValue({ record, model });
    const { projectId, runId, root } = await setup('Change the hero headline to Autumn sale');

    await handleRun(ctx, { runId }, new AbortController().signal);

    const o = await outcome(projectId, runId);
    expect(o.run).toMatchObject({ status: 'succeeded', steps: 2 });
    expect(o.toolCalls).toEqual(['update_props', 'finish']);
    expect(fake.runChecks).not.toHaveBeenCalled();
    expect(o.versions).toHaveLength(2);
    const { files } = await readVersionFiles(db, { projectId, versionId: o.versions[1]!.id });
    expect(files.get('src/App.tsx')).toContain(`<Hero headline={'Autumn sale'} />`);
    expect(await readFile(path.join(root, 'src/App.tsx'), 'utf8')).toContain('Autumn sale');
  });

  it('adds a custom FAQ section with create_file, passes run_checks, as one version', async () => {
    fake.runChecks.mockResolvedValue({ ok: true, errors: [] });
    const model = new MockLanguageModelV4({
      doStream: [
        step(['create_file', { path: 'src/sections/custom/Faq.tsx', content: FAQ }]),
        step([
          'add_section',
          { component: 'Faq', props: { title: 'Questions' }, from: './sections/custom/Faq' },
        ]),
        // Finishing before the checks is refused, so the model runs them.
        step(['finish', { summary: 'Added a FAQ section.' }]),
        step(['run_checks', {}]),
        step(['finish', { summary: 'Added a FAQ section.' }]),
      ],
    });
    fake.resolveModel.mockResolvedValue({ record, model });
    const { projectId, runId } = await setup('Add a custom FAQ section');

    await handleRun(ctx, { runId }, new AbortController().signal);

    const o = await outcome(projectId, runId);
    expect(o.run.status).toBe('succeeded');
    expect(o.toolCalls).toEqual(['create_file', 'add_section', 'finish', 'run_checks', 'finish']);
    expect(fake.runChecks).toHaveBeenCalledTimes(1);
    expect(o.payloads).toContainEqual({ type: 'check_result', ok: true, errors: [] });
    expect(o.payloads).toContainEqual(
      expect.objectContaining({ type: 'tool_result', isError: true }),
    );
    expect(o.versions).toHaveLength(2);
    const { files } = await readVersionFiles(db, { projectId, versionId: o.versions[1]!.id });
    expect(files.get('src/sections/custom/Faq.tsx')).toBe(FAQ);
    expect(files.get('src/App.tsx')).toContain(`import { Faq } from './sections/custom/Faq';`);
  });

  it('offers the model exactly the edit toolset: no shell or network tool', async () => {
    const model = new MockLanguageModelV4({
      doStream: [step(['finish', { summary: 'Nothing.' }])],
    });
    fake.resolveModel.mockResolvedValue({ record, model });
    const { runId } = await setup('Hi');

    await handleRun(ctx, { runId }, new AbortController().signal);

    const names = (model.doStreamCalls[0]!.tools ?? []).map((t) => t.name).sort();
    expect(names).toEqual([
      'add_section',
      'create_file',
      'edit_file',
      'finish',
      'get_catalog',
      'get_component',
      'list_assets',
      'move_section',
      'read_file',
      'remove_section',
      'run_checks',
      'set_theme_tokens',
      'update_props',
    ]);
  });

  it(`stops after ${MAX_STEPS} steps and creates no version`, async () => {
    expect(MAX_STEPS).toBe(12);
    const model = new MockLanguageModelV4({
      doStream: async () => step(['read_file', { path: 'src/App.tsx' }]),
    });
    fake.resolveModel.mockResolvedValue({ record, model });
    const { projectId, runId } = await setup('Loop forever');

    await handleRun(ctx, { runId }, new AbortController().signal);

    const o = await outcome(projectId, runId);
    expect(model.doStreamCalls).toHaveLength(12);
    expect(o.run.status).toBe('failed');
    expect(o.versions).toHaveLength(1);
  });
});

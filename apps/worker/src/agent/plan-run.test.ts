// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database. The model is mocked.
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  briefs,
  createDb,
  pageSpecs,
  projectMembers,
  projects,
  runEvents,
  runs,
  user,
} from '@page-flow/db';
import { PAGE_BRIEF_SCHEMA_VERSION, pageSpecSchema } from '@page-flow/shared';
import { env } from '../env.js';
import { handleRun, type Ctx } from '../jobs/run.js';
import { validateProps } from '../kit/catalog.js';

const fake = vi.hoisted(() => ({ resolveModel: vi.fn() }));
vi.mock('../env.js', () => ({ env: {} }));
vi.mock('../jobs/intake-parse.js', () => ({ parseUploads: vi.fn() }));
vi.mock('./models.js', async (orig) => ({
  ...(await orig<typeof import('./models.js')>()),
  resolveModel: fake.resolveModel,
}));

const url = process.env.TEST_DATABASE_URL;
const KIT = '0.0.0-plan';
const SECRET = 'CLIENT-SECRET-4e1c';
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
const answer = (obj: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(obj) }],
  finishReason: { unified: 'stop' as const, raw: undefined },
  usage: {
    inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 20, text: 20, reasoning: undefined },
  },
  warnings: [],
});
const record = {
  id: randomUUID(),
  provider: 'anthropic',
  modelId: 'mock',
  inputPricePerMtok: '1',
  outputPricePerMtok: '1',
  cachedInputPricePerMtok: null,
};

describe.skipIf(!url)('plan run', () => {
  const { db, pool } = createDb(url ?? '');
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const ctx = { db, boss: { send: vi.fn() }, log } as unknown as Ctx;
  const userId = randomUUID();
  let base = '';

  async function newRun(withBrief: boolean) {
    const [p] = await db
      .insert(projects)
      .values({
        slug: `pl-${randomUUID().slice(0, 8)}`,
        name: 'P',
        ownerId: userId,
        kitVersion: KIT,
      })
      .returning();
    await db.insert(projectMembers).values({ projectId: p!.id, userId });
    if (withBrief)
      await db.insert(briefs).values({
        projectId: p!.id,
        revision: 1,
        createdBy: userId,
        content: {
          schemaVersion: PAGE_BRIEF_SCHEMA_VERSION,
          businessName: 'Acme',
          summary: `Anvils. ${SECRET}`,
          goal: 'Book a tour',
          brand: { colors: ['#ffff00'], fonts: [] },
        },
      });
    const [run] = await db
      .insert(runs)
      .values({ projectId: p!.id, kind: 'plan', createdBy: userId })
      .returning();
    return { projectId: p!.id, runId: run!.id };
  }

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'pf-plan-'));
    await mkdir(path.join(base, KIT));
    await writeFile(path.join(base, KIT, 'catalog.json'), JSON.stringify(catalog));
    await writeFile(
      path.join(base, KIT, 'tokens.json'),
      JSON.stringify({ color: { primary: '#0a84ff', background: '#fff' } }),
    );
    Object.assign(env, { KITS_DIR: base, WORKSPACES_DIR: path.join(base, 'ws') });
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
  });
  beforeEach(() => vi.clearAllMocks());
  afterAll(async () => {
    await pool.end();
    await rm(base, { recursive: true, force: true });
  });

  it('turns the latest brief into a proposed page spec', async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [
        answer({ sections: ['Hero'], theme: [{ token: 'primary', color: '#ffff00' }] }),
        answer({ headline: 'Hand-forged anvils' }),
      ],
    });
    fake.resolveModel.mockResolvedValue({ record, model });
    const { projectId, runId } = await newRun(true);

    await handleRun(ctx, { runId }, new AbortController().signal);

    const [r] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(r).toMatchObject({ status: 'succeeded', steps: 2, model: 'anthropic/mock' });
    expect(fake.resolveModel).toHaveBeenCalledWith(db, 'planner', {
      userId,
      emit: expect.any(Function),
    });
    const specs = await db.select().from(pageSpecs).where(eq(pageSpecs.projectId, projectId));
    expect(specs).toHaveLength(1);
    expect(specs[0]!.status).toBe('proposed');
    const [brief] = await db.select().from(briefs).where(eq(briefs.projectId, projectId));
    expect(specs[0]!.briefId).toBe(brief!.id);
    const plan = pageSpecSchema.parse(specs[0]!.plan);
    for (const s of plan.sections) {
      expect(validateProps(catalog, s.component, s.props)).toEqual({ ok: true });
    }
    const events = await db
      .select({ payload: runEvents.payload })
      .from(runEvents)
      .where(eq(runEvents.runId, runId))
      .orderBy(asc(runEvents.seq));
    const payloads = events.map((e) => e.payload as { type: string });
    expect(payloads.map((e) => e.type)).toContain('contrast_adjusted');
    expect(JSON.stringify(payloads)).not.toContain(SECRET);
  });

  it('fails without a brief and writes no spec', async () => {
    const { projectId, runId } = await newRun(false);
    await handleRun(ctx, { runId }, new AbortController().signal);
    const [r] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(r).toMatchObject({ status: 'failed', error: 'Write a Page Brief before planning.' });
    expect(await db.select().from(pageSpecs).where(eq(pageSpecs.projectId, projectId))).toEqual([]);
    expect(fake.resolveModel).not.toHaveBeenCalled();
  });
});

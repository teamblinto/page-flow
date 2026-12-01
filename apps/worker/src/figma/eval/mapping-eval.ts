// Real-model Figma mapping eval (P14.5, D29h): report only, no threshold until D14.
// Run: pnpm --filter @page-flow/worker build
//      EVAL_PROVIDER=anthropic EVAL_MODEL=<model id> ANTHROPIC_API_KEY=… node apps/worker/dist/figma/eval/mapping-eval.js
// (EVAL_PROVIDER=openai reads OPENAI_API_KEY.) For each synthetic fixture it runs mapFigmaDesign on the fixture's
// expected FigmaDesign with the fixture kit's catalogue, one model for both the outline (vision) and the props
// (planner) calls, and prints expected vs actual target per section index, the match rate, calls, tokens and
// latency. Nothing is written anywhere: usage is counted in memory instead of `llm_calls`. Exit 0 whatever the
// match rate; `mapping eval skipped` without a provider, model or key.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { LanguageModel } from 'ai';
import {
  catalogSchema,
  themeTokensSchema,
  type Catalog,
  type RunEvent,
  type ThemeTokens,
} from '@page-flow/shared';
import type { mapFigmaDesign as MapFigmaDesign } from '../../agent/figma-import.js';
import { SERVER_KEY_ENV, buildModel, isKeyedProvider } from '../../agent/build-model.js';
import type { FigmaImageAsset } from '../index.js';
import { FIGMA_FIXTURE_NAMES, loadFigmaFixture, type FigmaFixtureName } from '../fixtures/index.js';
// Labels: the fixture kit has one component, `Hero` ("Top of the page: headline and one call to action"). Each
// fixture's first section is a headline with a call to action, so it is labelled `Hero`; every other section
// (features, pricing, FAQ, gallery, contact, schedule, speakers, a 3D venue map, footers) has no kit component
// that can show it and is labelled `custom`. Relabel against the real kit's names when it replaces the fixture kit
// and real frames replace the synthetic fixtures.
import labelsJson from './expected-targets.json' with { type: 'json' };

const REPO = path.resolve(import.meta.dirname, '../../../../..');
const KIT_DIR = path.join(REPO, 'infra/lp-runtime/fixture-kit');
const FIXTURE_TIMEOUT_MS = 5 * 60_000;

export type Labels = Record<FigmaFixtureName, { index: number; expected: string }[]>;
export const LABELS = labelsJson.fixtures as Labels;

export type FixtureReport = {
  fixture: FigmaFixtureName;
  sections: { index: number; expected: string; actual: string | null; match: boolean }[];
  matched: number;
  total: number;
  /** matched / total, 0..1. */
  matchRate: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** Wall time of the whole mapping; `modelMs` is the time spent inside model calls. */
  latencyMs: number;
  modelMs: number;
  /** The run's failure text (fixed texts only), e.g. every section mapped to custom. */
  error?: string;
};

export async function loadFixtureKit(): Promise<{ catalog: Catalog; kit: ThemeTokens }> {
  const read = async (f: string) => JSON.parse(await readFile(path.join(KIT_DIR, f), 'utf8'));
  return {
    catalog: catalogSchema.parse(await read('catalog.json')),
    kit: themeTokensSchema.parse(await read('tokens.json')),
  };
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** The render and the fills as the fetch would hand them over, built from the fixture's download bytes. */
function fixtureImages(name: FigmaFixtureName) {
  const fx = loadFigmaFixture(name);
  const renders = fx.answers.renders.body as { images: Record<string, string | null> };
  const renderBytes = fx.downloads[renders.images[fx.nodeId] ?? ''];
  if (!renderBytes) throw new Error(`fixture ${name} has no render bytes`);
  const fillUrls =
    (fx.answers.image_fills.body as { meta?: { images?: Record<string, string> } }).meta?.images ??
    {};
  const images: Record<string, FigmaImageAsset> = {};
  for (const img of fx.expected.images) {
    const bytes = img.role === 'fill' ? fx.downloads[fillUrls[img.ref] ?? ''] : undefined;
    if (bytes)
      images[img.ref] = { assetId: randomUUID(), processedHash: sha256(bytes), ext: 'png' };
  }
  return {
    design: fx.expected,
    render: { data: new Uint8Array(renderBytes), mediaType: 'image/png' },
    images,
  };
}

/** Maps one fixture with `model` and scores the outline against its labels. */
export async function evaluateFixture(opts: {
  name: FigmaFixtureName;
  model: LanguageModel;
  catalog: Catalog;
  kit: ThemeTokens;
  labels: Labels;
  map: typeof MapFigmaDesign;
}): Promise<FixtureReport> {
  const { design, render, images } = fixtureImages(opts.name);
  const actual = new Map<number, string>();
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let modelMs = 0;
  const caller = {
    model: opts.model,
    onUsage: async (
      usage: { inputTokens: number | undefined; outputTokens: number | undefined },
      ms: number,
    ) => {
      calls++;
      inputTokens += usage.inputTokens ?? 0;
      outputTokens += usage.outputTokens ?? 0;
      modelMs += ms;
      return { tokens: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0), cost: 0 };
    },
  };
  const emit = async (e: RunEvent) => {
    if (e.type === 'figma_section_mapped') actual.set(e.index, e.target);
  };
  const started = Date.now();
  let error: string | undefined;
  try {
    await opts.map({
      outlineModel: caller,
      sectionModel: caller,
      catalog: opts.catalog,
      kit: opts.kit,
      design,
      images,
      render,
      emit,
      log: { warn: () => {} },
      signal: AbortSignal.timeout(FIXTURE_TIMEOUT_MS),
      budget: { maxTokens: 2_000_000, maxCost: Number.POSITIVE_INFINITY },
    });
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const latencyMs = Date.now() - started;
  const sections = opts.labels[opts.name].map(({ index, expected }) => {
    const got = actual.get(index) ?? null;
    return { index, expected, actual: got, match: got === expected };
  });
  const matched = sections.filter((s) => s.match).length;
  return {
    fixture: opts.name,
    sections,
    matched,
    total: sections.length,
    matchRate: sections.length ? matched / sections.length : 0,
    calls,
    inputTokens,
    outputTokens,
    latencyMs,
    modelMs,
    ...(error !== undefined && { error }),
  };
}

export function formatReport(reports: FixtureReport[], model: string): string {
  const lines = [`mapping eval: ${model}, report only (no threshold until D14)`];
  let matched = 0;
  let total = 0;
  for (const r of reports) {
    matched += r.matched;
    total += r.total;
    lines.push(
      `${r.fixture}: ${r.matched}/${r.total} (${Math.round(r.matchRate * 100)}%) calls=${r.calls} ` +
        `tokens=${r.inputTokens}+${r.outputTokens} latency=${r.latencyMs}ms model=${r.modelMs}ms`,
    );
    for (const s of r.sections)
      lines.push(
        `  section ${s.index}: expected ${s.expected}, actual ${s.actual ?? '(none)'} ${s.match ? 'ok' : 'MISS'}`,
      );
    if (r.error) lines.push(`  run error: ${r.error}`);
  }
  lines.push(`overall: ${matched}/${total} (${total ? Math.round((matched / total) * 100) : 0}%)`);
  return lines.join('\n');
}

/**
 * figma-import.ts reads the worker env when it loads, which exits without one. mapFigmaDesign itself touches no
 * env, database or Docker, so placeholders fill only the variables that are missing.
 */
function placeholderWorkerEnv(e: NodeJS.ProcessEnv): void {
  const fill: Record<string, string> = {
    DATABASE_URL: 'postgres://unused:unused@127.0.0.1:1/unused',
    APP_URL: 'https://app.example.com',
    ROOT_DOMAIN: 'example.com',
    PROVIDER_KEY_SECRET: randomBytes(32).toString('base64'),
    DOCKER_HOST: 'unix:///nonexistent.sock',
    WORKSPACES_DIR: '/nonexistent',
    WORKSPACES_HOST_DIR: '/nonexistent',
    PREVIEWS_DIR: '/nonexistent',
    ASSETS_DIR: '/nonexistent',
    ASSETS_HOST_DIR: '/nonexistent',
    INTAKE_IMAGE: 'unused',
  };
  for (const [k, v] of Object.entries(fill)) if (!e[k]) e[k] = v;
}

/** Exit code: 0 whatever the match rate, 1 only for a setup error (an unknown provider, a missing fixture). */
export async function main(e: NodeJS.ProcessEnv = process.env): Promise<number> {
  const provider = e.EVAL_PROVIDER;
  const modelId = e.EVAL_MODEL;
  const key = provider && isKeyedProvider(provider) ? e[SERVER_KEY_ENV[provider]] : undefined;
  if (!provider || !modelId || (isKeyedProvider(provider) && !key)) {
    console.log('mapping eval skipped');
    return 0;
  }
  try {
    const model = buildModel({ provider, modelId }, 'vision', key ?? '');
    placeholderWorkerEnv(process.env);
    const { mapFigmaDesign } = await import('../../agent/figma-import.js');
    const { catalog, kit } = await loadFixtureKit();
    const reports: FixtureReport[] = [];
    for (const name of FIGMA_FIXTURE_NAMES)
      reports.push(
        await evaluateFixture({ name, model, catalog, kit, labels: LABELS, map: mapFigmaDesign }),
      );
    console.log(formatReport(reports, `${provider}/${modelId}`));
    return 0;
  } catch (err) {
    // buildModel's errors name the provider, never the key.
    console.error(`mapping eval failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}

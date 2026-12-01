// Synthetic Figma fixtures (D29h, see README.md): hand-written answers in the documented REST shapes, the expected
// normalised design, and a fake `fetch` that serves them. Shared by the fetch tests (P14.2), the mapping tests
// (P14.3) and the evals (P14.5).
import {
  FIGMA_API_BASE,
  figmaApiFileKey,
  figmaDesignSchema,
  parseFigmaUrl,
  type FigmaDesign,
  type FigmaUrl,
} from '@page-flow/shared';
import eventExpected from './event/expected.json' with { type: 'json' };
import eventFile from './event/file.json' with { type: 'json' };
import eventFixture from './event/fixture.json' with { type: 'json' };
import eventFills from './event/image-fills.json' with { type: 'json' };
import eventNodes from './event/nodes.json' with { type: 'json' };
import eventRenders from './event/renders.json' with { type: 'json' };
import eventStyles from './event/styles.json' with { type: 'json' };
import eventVariables from './event/variables.json' with { type: 'json' };
import pngs from './pngs.json' with { type: 'json' };
import portfolioExpected from './portfolio/expected.json' with { type: 'json' };
import portfolioFile from './portfolio/file.json' with { type: 'json' };
import portfolioFixture from './portfolio/fixture.json' with { type: 'json' };
import portfolioFills from './portfolio/image-fills.json' with { type: 'json' };
import portfolioNodes from './portfolio/nodes.json' with { type: 'json' };
import portfolioRenders from './portfolio/renders.json' with { type: 'json' };
import portfolioStyles from './portfolio/styles.json' with { type: 'json' };
import portfolioVariables from './portfolio/variables.json' with { type: 'json' };
import saasExpected from './saas-landing/expected.json' with { type: 'json' };
import saasFile from './saas-landing/file.json' with { type: 'json' };
import saasFixture from './saas-landing/fixture.json' with { type: 'json' };
import saasFills from './saas-landing/image-fills.json' with { type: 'json' };
import saasNodes from './saas-landing/nodes.json' with { type: 'json' };
import saasRenders from './saas-landing/renders.json' with { type: 'json' };
import saasStyles from './saas-landing/styles.json' with { type: 'json' };
import saasVariables from './saas-landing/variables.json' with { type: 'json' };

export const FIGMA_FIXTURE_NAMES = ['saas-landing', 'portfolio', 'event'] as const;
export type FigmaFixtureName = (typeof FIGMA_FIXTURE_NAMES)[number];

/** The Figma API endpoints a fixture answers. */
export type FigmaFixtureEndpoint =
  'file' | 'nodes' | 'renders' | 'image_fills' | 'styles' | 'variables';

export type FigmaFixture = {
  name: FigmaFixtureName;
  /** The frame URL a member would paste. */
  url: string;
  parsedUrl: FigmaUrl;
  /** The key the API is called with (the branch key for a branch URL). */
  fileKey: string;
  nodeId: string;
  version: string;
  /** Status and body per endpoint (a non-200 status is an error answer, e.g. variables 403). */
  answers: Record<FigmaFixtureEndpoint, { status: number; body: unknown }>;
  /** Download URL → PNG bytes. A fill ref whose URL is missing here or in `image_fills` cannot be downloaded. */
  downloads: Record<string, Buffer>;
  /** What `fetchFigmaDesign` returns as `design` for these answers. */
  expected: FigmaDesign;
  /** Every node name and text of the frame: none may reach a log line, an error or a run event. */
  designStrings: string[];
};

type Raw = {
  fixture: {
    url: string;
    statuses: Partial<Record<FigmaFixtureEndpoint, number>>;
    downloads: Record<string, string>;
  };
  file: unknown;
  nodes: unknown;
  renders: unknown;
  fills: unknown;
  styles: unknown;
  variables: unknown;
  expected: unknown;
};

const RAW: Record<FigmaFixtureName, Raw> = {
  'saas-landing': {
    fixture: saasFixture,
    file: saasFile,
    nodes: saasNodes,
    renders: saasRenders,
    fills: saasFills,
    styles: saasStyles,
    variables: saasVariables,
    expected: saasExpected,
  },
  portfolio: {
    fixture: portfolioFixture,
    file: portfolioFile,
    nodes: portfolioNodes,
    renders: portfolioRenders,
    fills: portfolioFills,
    styles: portfolioStyles,
    variables: portfolioVariables,
    expected: portfolioExpected,
  },
  event: {
    fixture: eventFixture,
    file: eventFile,
    nodes: eventNodes,
    renders: eventRenders,
    fills: eventFills,
    styles: eventStyles,
    variables: eventVariables,
    expected: eventExpected,
  },
};

function strings(node: unknown, out: Set<string>): void {
  const stack = [node];
  while (stack.length) {
    const n = stack.pop() as { name?: unknown; characters?: unknown; children?: unknown } | null;
    if (!n || typeof n !== 'object') continue;
    if (typeof n.name === 'string') out.add(n.name);
    if (typeof n.characters === 'string') out.add(n.characters);
    if (Array.isArray(n.children)) stack.push(...(n.children as unknown[]));
  }
}

/** A fresh copy of a fixture (callers may mutate the answers). */
export function loadFigmaFixture(name: FigmaFixtureName): FigmaFixture {
  const raw = structuredClone(RAW[name]);
  const parsedUrl = parseFigmaUrl(raw.fixture.url);
  if (!parsedUrl) throw new Error(`fixture ${name} has an invalid URL`);
  const version = (raw.file as { version: string }).version;
  const pngBytes = pngs as Record<string, string>;
  const downloads: Record<string, Buffer> = {};
  for (const [url, png] of Object.entries(raw.fixture.downloads))
    downloads[url] = Buffer.from(pngBytes[png]!, 'base64');
  const status = (e: FigmaFixtureEndpoint) => raw.fixture.statuses[e] ?? 200;
  const designStrings = new Set<string>();
  strings(raw.nodes, designStrings);
  for (const s of [...designStrings]) if (s.length < 4) designStrings.delete(s); // '$0' etc. match too much
  return {
    name,
    url: raw.fixture.url,
    parsedUrl,
    fileKey: figmaApiFileKey(parsedUrl),
    nodeId: parsedUrl.nodeId,
    version,
    answers: {
      file: { status: status('file'), body: raw.file },
      nodes: { status: status('nodes'), body: raw.nodes },
      renders: { status: status('renders'), body: raw.renders },
      image_fills: { status: status('image_fills'), body: raw.fills },
      styles: { status: status('styles'), body: raw.styles },
      variables: { status: status('variables'), body: raw.variables },
    },
    downloads,
    expected: figmaDesignSchema.parse(raw.expected),
    designStrings: [...designStrings],
  };
}

/** Which endpoint a Figma API URL is, for this fixture's file key; null for anything else. */
export function figmaFixtureEndpoint(url: URL, fileKey: string): FigmaFixtureEndpoint | null {
  if (url.origin !== FIGMA_API_BASE) return null;
  const p = url.pathname;
  const k = encodeURIComponent(fileKey);
  if (p === `/v1/files/${k}` && url.searchParams.get('depth') === '1') return 'file';
  if (p === `/v1/files/${k}/nodes`) return 'nodes';
  if (p === `/v1/images/${k}`) return 'renders';
  if (p === `/v1/files/${k}/images`) return 'image_fills';
  if (p === `/v1/files/${k}/styles`) return 'styles';
  if (p === `/v1/files/${k}/variables/local`) return 'variables';
  return null;
}

export type FixtureRequest = {
  url: string;
  /** The Figma endpoint, or 'download' for any other URL. */
  endpoint: FigmaFixtureEndpoint | 'download';
  headers: Headers;
  redirect: RequestInit['redirect'];
};

/**
 * A `fetch` that answers from the fixture and records every request. `respond` may return a Response to override
 * one request (a 429, a hang, a redirect…). A request whose signal aborts rejects, as fetch does.
 */
export function figmaFixtureFetch(
  fx: FigmaFixture,
  respond?: (req: FixtureRequest, n: number) => Response | Promise<Response> | undefined,
): { fetch: typeof fetch; requests: FixtureRequest[] } {
  const requests: FixtureRequest[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const endpoint = figmaFixtureEndpoint(url, fx.fileKey) ?? 'download';
    const req: FixtureRequest = {
      url: url.href,
      endpoint,
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
    };
    requests.push(req);
    const signal = init?.signal;
    signal?.throwIfAborted();
    const custom = respond?.(req, requests.length);
    const answer = custom
      ? await Promise.race([
          custom,
          new Promise<never>((_, reject) =>
            signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
          ),
        ])
      : undefined;
    if (answer) return answer;
    if (endpoint === 'download') {
      const bytes = fx.downloads[url.href];
      return bytes
        ? new Response(new Uint8Array(bytes), { headers: { 'content-type': 'image/png' } })
        : new Response('missing', { status: 404 });
    }
    const a = fx.answers[endpoint];
    return Response.json(a.body, { status: a.status });
  };
  return { fetch: fetchImpl as typeof fetch, requests };
}

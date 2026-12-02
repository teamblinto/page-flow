// Figma is the synthetic fixtures behind a fake fetch; nothing reaches the network.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FIGMA_FIXTURE_NAMES,
  figmaFixtureFetch,
  loadFigmaFixture,
} from '../figma/fixtures/index.js';
import { main } from './figma-smoke.js';

const TOKEN = 'figd_SMOKE-TOKEN-SENTINEL-1234567890';

function capture() {
  const lines: string[] = [];
  const push = (...a: unknown[]) => void lines.push(a.map(String).join(' '));
  vi.spyOn(console, 'log').mockImplementation(push);
  vi.spyOn(console, 'error').mockImplementation(push);
  vi.spyOn(console, 'warn').mockImplementation(push);
  vi.spyOn(console, 'info').mockImplementation(push);
  return lines;
}

afterEach(() => vi.restoreAllMocks());

describe('figma smoke', () => {
  it('prints exactly "figma smoke skipped" and exits 0 when the token or the URL is missing', async () => {
    const lines = capture();
    const fetch = vi.fn<typeof globalThis.fetch>();
    const url = loadFigmaFixture('saas-landing').url;
    expect(await main({}, { fetch })).toBe(0);
    expect(await main({ FIGMA_SMOKE_TOKEN: TOKEN }, { fetch })).toBe(0);
    expect(await main({ FIGMA_SMOKE_URL: url }, { fetch })).toBe(0);
    expect(await main({ FIGMA_SMOKE_TOKEN: '', FIGMA_SMOKE_URL: url }, { fetch })).toBe(0);
    expect(lines).toEqual(Array(4).fill('figma smoke skipped'));
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(FIGMA_FIXTURE_NAMES)(
    'passes on %s and prints counts only: no token, file key or design string',
    async (name) => {
      const fx = loadFigmaFixture(name);
      const { fetch, requests } = figmaFixtureFetch(fx);
      const lines = capture();
      expect(await main({ FIGMA_SMOKE_TOKEN: TOKEN, FIGMA_SMOKE_URL: fx.url }, { fetch })).toBe(0);

      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(
        new RegExp(
          `^figma smoke passed: sections=${fx.expected.sections.length} texts=\\d+ images=${fx.expected.images.length} ` +
            `colors=${fx.expected.colors.length} textStyles=\\d+ styles=available variables=(available|unavailable) fillUrls=\\d+ ` +
            `renderBytes=[1-9]\\d* requests=\\d+$`,
        ),
      );
      const out = lines.join('\n');
      for (const s of [TOKEN, fx.fileKey, fx.parsedUrl.fileKey, fx.nodeId, ...fx.designStrings])
        expect(out).not.toContain(s);
      expect(out).toContain(
        `variables=${fx.answers.variables.status === 200 ? 'available' : 'unavailable'}`,
      );
      // Every endpoint once, plus the render download; the token only ever goes to the API.
      expect(requests.map((r) => r.endpoint).sort()).toEqual(
        ['download', 'image_fills', 'nodes', 'renders', 'styles', 'variables'].sort(),
      );
      for (const r of requests)
        expect(r.headers.get('x-figma-token')).toBe(r.endpoint === 'download' ? null : TOKEN);
    },
  );

  it('fails with exit 1 and prints only the hostname when a render URL is on another host', async () => {
    const fx = loadFigmaFixture('saas-landing');
    const evil = 'https://evil.example.com/steal/render-secret-path.png?sig=abc';
    const { fetch, requests } = figmaFixtureFetch(fx, (req) =>
      req.endpoint === 'renders'
        ? Response.json({ err: null, images: { [fx.nodeId]: evil } })
        : undefined,
    );
    const lines = capture();
    expect(await main({ FIGMA_SMOKE_TOKEN: TOKEN, FIGMA_SMOKE_URL: fx.url }, { fetch })).toBe(1);
    expect(lines).toEqual(['figma smoke failed: download host not allowed: evil.example.com']);
    expect(requests.some((r) => r.endpoint === 'download')).toBe(false);
  });

  it('fails when an image-fill URL is refused (http:), naming only the host', async () => {
    const fx = loadFigmaFixture('portfolio');
    const { fetch } = figmaFixtureFetch(fx, (req) =>
      req.endpoint === 'image_fills'
        ? Response.json({
            error: false,
            meta: { images: { a1: 'http://s3-alpha-sig.figma.com/img/a1?Signature=x' } },
          })
        : undefined,
    );
    const lines = capture();
    expect(await main({ FIGMA_SMOKE_TOKEN: TOKEN, FIGMA_SMOKE_URL: fx.url }, { fetch })).toBe(1);
    expect(lines).toEqual([
      'figma smoke failed: download host not allowed: s3-alpha-sig.figma.com',
    ]);
  });

  it('fails with the FigmaFetchError code and no token when Figma refuses the token', async () => {
    const fx = loadFigmaFixture('saas-landing');
    const { fetch } = figmaFixtureFetch(fx, () =>
      Response.json({ status: 403, err: `Invalid token ${TOKEN}` }, { status: 403 }),
    );
    const lines = capture();
    expect(await main({ FIGMA_SMOKE_TOKEN: TOKEN, FIGMA_SMOKE_URL: fx.url }, { fetch })).toBe(1);
    expect(lines).toEqual(['figma smoke failed: unauthorized']);
  });

  it('refuses a URL that is not a Figma frame before any request', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const lines = capture();
    expect(
      await main(
        { FIGMA_SMOKE_TOKEN: TOKEN, FIGMA_SMOKE_URL: 'https://figma.com.evil.com/design/x' },
        { fetch },
      ),
    ).toBe(1);
    expect(lines).toEqual(['figma smoke failed: FIGMA_SMOKE_URL is not a Figma design frame URL']);
    expect(fetch).not.toHaveBeenCalled();
  });
});

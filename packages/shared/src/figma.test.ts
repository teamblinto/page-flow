import { describe, expect, it } from 'vitest';
import {
  AI_PROVIDERS,
  countFigmaNodes,
  FIGMA_ASSET_PATH_RE,
  FIGMA_LIMITS,
  figmaAssetPath,
  FIGMA_NODE_LIMITS,
  FIGMA_TOKEN_PROVIDER,
  figmaApiFileKey,
  figmaCustomSectionsSchema,
  figmaDesignSchema,
  figmaFileVersionSchema,
  figmaImageFillsResponseSchema,
  figmaImportRunInputSchema,
  figmaLocalVariablesResponseSchema,
  figmaMappingSchema,
  figmaMeResponseSchema,
  figmaNodesResponseSchema,
  figmaRendersResponseSchema,
  figmaStylesResponseSchema,
  parseFigmaUrl,
  providerApiKeySchema,
  RUN_KINDS,
  runEventSchema,
  type FigmaDesign,
} from './index.js';

const KEY = 'AbCdEf0123456789XyZ';
const BRANCH = 'BrAnCh0123456789';

describe('parseFigmaUrl', () => {
  it.each([
    [`https://www.figma.com/design/${KEY}/Landing?node-id=1-2`, { fileKey: KEY, nodeId: '1:2' }],
    [`https://figma.com/design/${KEY}/Landing?node-id=12:345`, { fileKey: KEY, nodeId: '12:345' }],
    [`https://www.figma.com/file/${KEY}/Old-name?node-id=1%3A2`, { fileKey: KEY, nodeId: '1:2' }],
    [
      `https://www.figma.com/design/${KEY}/Landing?t=abc&node-id=0-1&m=dev#frag`,
      { fileKey: KEY, nodeId: '0:1' },
    ],
    [
      `https://www.figma.com/design/${KEY}/branch/${BRANCH}/Landing?node-id=3-4`,
      { fileKey: KEY, branchKey: BRANCH, nodeId: '3:4' },
    ],
  ])('accepts %s', (url, expected) => {
    expect(parseFigmaUrl(url)).toEqual(expected);
  });

  it.each([
    ['other host', `https://evil.com/design/${KEY}/x?node-id=1-2`],
    ['suffix host', `https://figma.com.evil.com/design/${KEY}/x?node-id=1-2`],
    ['host in path', `https://evil.com/figma.com/design/${KEY}/x?node-id=1-2`],
    ['subdomain', `https://api.figma.com/design/${KEY}/x?node-id=1-2`],
    ['userinfo', `https://figma.com@evil.com/design/${KEY}/x?node-id=1-2`],
    ['userinfo on figma', `https://user@figma.com/design/${KEY}/x?node-id=1-2`],
    ['port', `https://figma.com:8443/design/${KEY}/x?node-id=1-2`],
    ['default port', `https://figma.com:443/design/${KEY}/x?node-id=1-2`],
    ['http', `http://www.figma.com/design/${KEY}/x?node-id=1-2`],
    ['backslash', `https://figma.com\\@evil.com/design/${KEY}/x?node-id=1-2`],
    ['leading space', ` https://figma.com/design/${KEY}/x?node-id=1-2`],
    ['control char', `https://figma.com/design/${KEY}/x\u0000?node-id=1-2`],
    ['tab', `https://figma.com/design/${KEY}/x\t?node-id=1-2`],
    ['board', `https://www.figma.com/board/${KEY}/x?node-id=1-2`],
    ['slides', `https://www.figma.com/slides/${KEY}/x?node-id=1-2`],
    ['make', `https://www.figma.com/make/${KEY}/x?node-id=1-2`],
    ['proto', `https://www.figma.com/proto/${KEY}/x?node-id=1-2`],
    ['deck', `https://www.figma.com/deck/${KEY}/x?node-id=1-2`],
    ['branch under file', `https://www.figma.com/file/${KEY}/branch/${BRANCH}/x?node-id=1-2`],
    ['no name', `https://www.figma.com/design/${KEY}?node-id=1-2`],
    ['extra segment', `https://www.figma.com/design/${KEY}/x/y?node-id=1-2`],
    ['short key', `https://www.figma.com/design/abc/x?node-id=1-2`],
    ['key with symbols', `https://www.figma.com/design/${KEY}-_/x?node-id=1-2`],
    ['bad branch key', `https://www.figma.com/design/${KEY}/branch/b!/x?node-id=1-2`],
    ['missing node-id', `https://www.figma.com/design/${KEY}/x`],
    ['empty node-id', `https://www.figma.com/design/${KEY}/x?node-id=`],
    ['bad node-id', `https://www.figma.com/design/${KEY}/x?node-id=1-2-3`],
    ['two node-ids', `https://www.figma.com/design/${KEY}/x?node-id=1-2&node-id=3-4`],
    ['too long', `https://www.figma.com/design/${KEY}/${'x'.repeat(2048)}?node-id=1-2`],
    ['not a url', 'figma.com/design'],
  ])('rejects %s', (_, url) => {
    expect(parseFigmaUrl(url)).toBeNull();
  });

  it('reads a branch through the branch key', () => {
    expect(figmaApiFileKey(parseFigmaUrl(`https://figma.com/design/${KEY}/x?node-id=1-2`)!)).toBe(
      KEY,
    );
    expect(
      figmaApiFileKey(
        parseFigmaUrl(`https://figma.com/design/${KEY}/branch/${BRANCH}/x?node-id=1-2`)!,
      ),
    ).toBe(BRANCH);
  });
});

describe('figma asset path marker', () => {
  it('is never a relative path under raw/', () => {
    expect(figmaAssetPath(KEY, 'render')).toBe(`figma:${KEY}/render`);
    expect(FIGMA_ASSET_PATH_RE.test(figmaAssetPath(KEY, 'abc123'))).toBe(true);
    expect(FIGMA_ASSET_PATH_RE.test(figmaAssetPath(KEY, '../x'))).toBe(false);
    expect(FIGMA_ASSET_PATH_RE.test(`raw/${KEY}/abc.png`)).toBe(false);
  });
});

describe('figma token', () => {
  it('is a provider key that no model can use', () => {
    expect(FIGMA_TOKEN_PROVIDER).toBe('figma');
    expect(Object.keys(AI_PROVIDERS)).not.toContain('figma');
  });

  it('accepts the shape of a Figma personal access token', () => {
    const pat = 'figd_' + 'aB3-_x'.repeat(7);
    expect(providerApiKeySchema.safeParse(pat).success).toBe(true);
  });
});

const textNode = {
  id: '1:5',
  name: 'Headline',
  type: 'TEXT',
  characters: 'Forged to last',
  absoluteBoundingBox: { x: 0, y: 0, width: 600, height: 80 },
  style: { fontFamily: 'Inter', fontSize: 64, fontWeight: 700, lineHeightPx: 72, extra: 1 },
  styles: { text: '1:100' },
  fills: [{ type: 'SOLID', color: { r: 0.1, g: 0.1, b: 0.1, a: 1 } }],
  blendMode: 'PASS_THROUGH',
};
const frame = {
  id: '1:2',
  name: 'Landing',
  type: 'FRAME',
  absoluteBoundingBox: { x: 0, y: 0, width: 1440, height: 3200 },
  children: [
    {
      id: '1:3',
      name: 'Hero',
      type: 'FRAME',
      absoluteBoundingBox: { x: 0, y: 0, width: 1440, height: 800 },
      fills: [{ type: 'IMAGE', imageRef: 'abc123', scaleMode: 'FILL' }],
      children: [textNode],
    },
  ],
};
const nodesAnswer = {
  name: 'Client site',
  lastModified: '2026-11-30T10:00:00Z',
  version: '1234567890',
  role: 'viewer',
  nodes: { '1:2': { document: frame, components: {}, styles: {} } },
};

/** A chain `levels` deep. */
const chain = (levels: number) => {
  let node: Record<string, unknown> = { id: '9:9', name: 'leaf', type: 'RECTANGLE' };
  for (let i = 1; i < levels; i++)
    node = { id: `9:${i}`, name: 'g', type: 'GROUP', children: [node] };
  return node;
};

describe('Figma REST answer schemas', () => {
  it('file version', () => {
    const ok = figmaFileVersionSchema.parse({
      name: 'Client site',
      version: '1234567890',
      lastModified: '2026-11-30T10:00:00Z',
      document: { id: '0:0' },
      thumbnailUrl: 'https://example.com/t.png',
    });
    expect(ok).toEqual({
      name: 'Client site',
      version: '1234567890',
      lastModified: '2026-11-30T10:00:00Z',
    });
    expect(figmaFileVersionSchema.safeParse({ name: 'x', version: 12 }).success).toBe(false);
  });

  it('nodes: accepts a realistic tree and drops unknown keys', () => {
    const parsed = figmaNodesResponseSchema.parse(nodesAnswer);
    const doc = parsed.nodes['1:2']!.document;
    expect(doc.children![0]!.children![0]!.characters).toBe('Forged to last');
    expect(doc.children![0]!.fills![0]!.imageRef).toBe('abc123');
    expect(JSON.stringify(parsed)).not.toContain('PASS_THROUGH');
    expect(
      figmaNodesResponseSchema.parse({ ...nodesAnswer, nodes: { '1:2': null } }).nodes,
    ).toEqual({ '1:2': null });
  });

  it('nodes: rejects wrong shapes', () => {
    expect(figmaNodesResponseSchema.safeParse({ nodes: {} }).success).toBe(false);
    expect(figmaNodesResponseSchema.safeParse('nope').success).toBe(false);
    const badColour = structuredClone(nodesAnswer);
    badColour.nodes['1:2'].document.children[0]!.children[0]!.fills[0]!.color!.r = 3;
    expect(figmaNodesResponseSchema.safeParse(badColour).success).toBe(false);
    const noId = structuredClone(nodesAnswer) as { nodes: Record<string, { document: object }> };
    noId.nodes['1:2']!.document = { name: 'x', type: 'FRAME' };
    expect(figmaNodesResponseSchema.safeParse(noId).success).toBe(false);
  });

  it('nodes: caps depth and node count', () => {
    const at = (document: unknown) => ({ ...nodesAnswer, nodes: { '1:2': { document } } });
    expect(figmaNodesResponseSchema.safeParse(at(chain(FIGMA_NODE_LIMITS.maxDepth))).success).toBe(
      true,
    );
    const deep = figmaNodesResponseSchema.safeParse(at(chain(FIGMA_NODE_LIMITS.maxDepth + 1)));
    expect(deep.error?.issues[0]?.message).toBe('node tree too deep');
    // Far deeper than any recursive parser could survive; the walker refuses it first.
    expect(figmaNodesResponseSchema.safeParse(at(chain(100_000))).success).toBe(false);
    const leaves = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: `2:${i}`, name: 'r', type: 'RECTANGLE' }));
    const wide = {
      id: '1:2',
      name: 'f',
      type: 'FRAME',
      children: leaves(FIGMA_NODE_LIMITS.maxNodes),
    };
    const many = figmaNodesResponseSchema.safeParse(at(wide));
    expect(many.error?.issues[0]?.message).toBe('too many nodes');
    wide.children.pop();
    expect(figmaNodesResponseSchema.safeParse(at(wide)).success).toBe(true);
  });

  it('countFigmaNodes counts and stops at the caps', () => {
    expect(countFigmaNodes(frame)).toEqual({ count: 3, depth: 3 });
    expect(countFigmaNodes(null)).toEqual({ count: 1, depth: 1 });
    expect(countFigmaNodes(chain(1000), { maxDepth: 10, maxNodes: 50 }).depth).toBe(11);
  });

  it('renders', () => {
    const ok = {
      err: null,
      images: { '1:2': 'https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/x', '1:9': null },
    };
    expect(figmaRendersResponseSchema.parse(ok)).toEqual(ok);
    expect(figmaRendersResponseSchema.safeParse({ images: {} }).success).toBe(false);
    expect(figmaRendersResponseSchema.safeParse({ err: null, images: { '1:2': 5 } }).success).toBe(
      false,
    );
  });

  it('image fills', () => {
    const ok = {
      error: false,
      status: 200,
      meta: { images: { abc123: 'https://s3-alpha-sig.figma.com/img/ab/cd/abc123' } },
    };
    expect(figmaImageFillsResponseSchema.parse(ok)).toEqual(ok);
    expect(figmaImageFillsResponseSchema.safeParse({ error: false, images: {} }).success).toBe(
      false,
    );
  });

  it('styles', () => {
    const ok = {
      error: false,
      status: 200,
      meta: {
        styles: [
          {
            key: 'k1',
            file_key: KEY,
            node_id: '1:100',
            style_type: 'TEXT',
            name: 'Heading/H1',
            description: '',
            created_at: '2026-01-01T00:00:00Z',
          },
          { key: 'k2', node_id: '1:101', style_type: 'FILL', name: 'Brand/Primary' },
        ],
      },
    };
    expect(figmaStylesResponseSchema.parse(ok).meta.styles).toHaveLength(2);
    const bad = structuredClone(ok);
    bad.meta.styles[1]!.style_type = 'COLOR';
    expect(figmaStylesResponseSchema.safeParse(bad).success).toBe(false);
  });

  it('local variables', () => {
    const ok = {
      status: 200,
      error: false,
      meta: {
        variables: {
          'VariableID:1:1': {
            id: 'VariableID:1:1',
            name: 'color/primary',
            key: 'abc',
            resolvedType: 'COLOR',
            valuesByMode: { '1:0': { r: 0, g: 0.5, b: 1, a: 1 } },
            variableCollectionId: 'VariableCollectionId:1:0',
            remote: false,
          },
        },
        variableCollections: {
          'VariableCollectionId:1:0': {
            id: 'VariableCollectionId:1:0',
            name: 'Brand',
            defaultModeId: '1:0',
            modes: [{ modeId: '1:0', name: 'Light' }],
          },
        },
      },
    };
    expect(figmaLocalVariablesResponseSchema.parse(ok).meta.variables['VariableID:1:1']!.name).toBe(
      'color/primary',
    );
    expect(figmaLocalVariablesResponseSchema.safeParse({ meta: { variables: {} } }).success).toBe(
      false,
    );
  });

  it('me drops the email', () => {
    const me = figmaMeResponseSchema.parse({
      id: '123',
      handle: 'Dana',
      email: 'dana@example.com',
      img_url: 'https://example.com/a.png',
    });
    expect(me).toEqual({ id: '123', handle: 'Dana' });
    expect(figmaMeResponseSchema.safeParse({ handle: 'x' }).success).toBe(false);
  });
});

const design: FigmaDesign = {
  fileKey: KEY,
  nodeId: '1:2',
  version: '1234567890',
  frame: { name: 'Landing', width: 1440, height: 3200 },
  sections: [
    {
      index: 0,
      nodeId: '1:3',
      name: 'Hero',
      box: { x: 0, y: 0, width: 1440, height: 800 },
      texts: [
        { nodeId: '1:5', name: 'Headline', characters: 'Forged', fontSize: 64, fontWeight: 700 },
      ],
      imageRefs: ['abc123'],
      childCount: 1,
    },
  ],
  colors: [{ name: 'Brand/Primary', hex: '#0a84ff', source: 'style' }],
  textStyles: [
    { name: 'H1', fontFamily: 'Inter', fontSize: 64, fontWeight: 700, lineHeightPx: 72 },
  ],
  images: [
    { ref: 'render', nodeId: '1:2', sectionIndex: null, role: 'render' },
    { ref: 'abc123', nodeId: '1:3', sectionIndex: 0, role: 'fill' },
  ],
};

describe('figmaDesignSchema', () => {
  it('accepts a design and is strict', () => {
    expect(figmaDesignSchema.parse(design)).toEqual(design);
    expect(figmaDesignSchema.safeParse({ ...design, extra: 1 }).success).toBe(false);
    const extraSection = { ...design.sections[0]!, raw: {} };
    expect(figmaDesignSchema.safeParse({ ...design, sections: [extraSection] }).success).toBe(
      false,
    );
  });

  it('enforces limits', () => {
    const s = design.sections[0]!;
    const sections = (n: number) => Array.from({ length: n }, (_, i) => ({ ...s, index: i }));
    expect(figmaDesignSchema.safeParse({ ...design, sections: [] }).success).toBe(false);
    expect(figmaDesignSchema.safeParse({ ...design, sections: sections(8) }).success).toBe(true);
    expect(figmaDesignSchema.safeParse({ ...design, sections: sections(9) }).success).toBe(false);
    const longName = { ...design, frame: { ...design.frame, name: 'x'.repeat(201) } };
    expect(figmaDesignSchema.safeParse(longName).success).toBe(false);
    const longText = [{ ...s, texts: [{ ...s.texts[0]!, characters: 'x'.repeat(5001) }] }];
    expect(figmaDesignSchema.safeParse({ ...design, sections: longText }).success).toBe(false);
    const colors = Array.from({ length: 65 }, () => design.colors[0]!);
    expect(figmaDesignSchema.safeParse({ ...design, colors }).success).toBe(false);
    const badHex = [{ hex: '0a84ff', source: 'fill' }];
    expect(figmaDesignSchema.safeParse({ ...design, colors: badHex }).success).toBe(false);
    const images = Array.from({ length: FIGMA_LIMITS.maxImages + 1 }, () => design.images[1]!);
    expect(figmaDesignSchema.safeParse({ ...design, images }).success).toBe(false);
    expect(figmaDesignSchema.safeParse({ ...design, nodeId: '1-2' }).success).toBe(false);
  });
});

describe('figmaMappingSchema', () => {
  const mapping = {
    sections: [
      { index: 0, nodeId: '1:3', name: 'Hero', target: { kind: 'kit', component: 'Hero' } },
      { index: 1, nodeId: '1:4', name: 'Odd bit', target: { kind: 'custom' } },
    ],
  };

  it('accepts kit and custom targets', () => {
    expect(figmaMappingSchema.parse(mapping)).toEqual(mapping);
  });

  it('is strict and bounded', () => {
    const with_ = (sections: unknown) => figmaMappingSchema.safeParse({ sections }).success;
    expect(figmaMappingSchema.safeParse({ ...mapping, x: 1 }).success).toBe(false);
    expect(with_([])).toBe(false);
    const s = mapping.sections[0]!;
    expect(with_(Array.from({ length: 9 }, (_, i) => ({ ...s, index: i })))).toBe(false);
    expect(with_([s, s])).toBe(false); // duplicate index
    expect(with_([{ ...s, target: { kind: 'kit', component: '' } }])).toBe(false);
    expect(with_([{ ...s, target: { kind: 'kit', component: 'x'.repeat(101) } }])).toBe(false);
    expect(with_([{ ...s, target: { kind: 'custom', component: 'Hero' } }])).toBe(false);
    expect(with_([{ ...s, target: { kind: 'other' } }])).toBe(false);
    expect(with_([{ ...s, name: 'x'.repeat(201) }])).toBe(false);
  });
});

describe('figmaCustomSectionsSchema', () => {
  const img = `/assets/${'a'.repeat(64)}.webp`;
  const entry = {
    index: 2,
    insertAfter: { position: 0, component: 'Hero' },
    width: 1440,
    height: 600,
    texts: ['Find the forge'],
    images: [img],
  };

  it('accepts custom sections, a leading one and none', () => {
    expect(figmaCustomSectionsSchema.parse([entry])).toEqual([entry]);
    expect(figmaCustomSectionsSchema.parse([{ ...entry, insertAfter: null }])).toHaveLength(1);
    expect(figmaCustomSectionsSchema.parse([])).toEqual([]);
  });

  it('is strict, bounded and takes only /assets/<sha256>.<ext> image paths', () => {
    const ok = (v: unknown) => figmaCustomSectionsSchema.safeParse(v).success;
    expect(ok([{ ...entry, file: 'src/x.tsx' }])).toBe(false);
    expect(ok([entry, entry])).toBe(false); // duplicate index
    expect(ok(Array.from({ length: 9 }, (_, i) => ({ ...entry, index: i })))).toBe(false);
    expect(ok([{ ...entry, index: 8 }])).toBe(false);
    expect(ok([{ ...entry, width: 1.5 }])).toBe(false);
    expect(ok([{ ...entry, texts: Array(201).fill('x') }])).toBe(false);
    expect(ok([{ ...entry, texts: ['x'.repeat(5_001)] }])).toBe(false);
    expect(ok([{ ...entry, insertAfter: { position: 0, component: '' } }])).toBe(false);
    for (const bad of [
      `/assets/${'a'.repeat(64)}.svg`,
      `/assets/${'A'.repeat(64)}.png`,
      `/assets/${'a'.repeat(63)}.png`,
      `https://evil.example/assets/${'a'.repeat(64)}.png`,
      `${img} ${img}`,
      `${img}?x=1`,
      'figma:AbCdEfGhIj/render',
      '../../etc/passwd',
    ])
      expect(ok([{ ...entry, images: [bad] }])).toBe(false);
  });
});

describe('figmaImportRunInputSchema', () => {
  const url = `https://www.figma.com/design/${KEY}/Landing?node-id=1-2`;

  it('accepts a URL with optional tokens', () => {
    expect(figmaImportRunInputSchema.parse({ url })).toEqual({ url });
    const tokens = { color: { primary: '#0a84ff' } };
    expect(figmaImportRunInputSchema.parse({ url, tokens })).toEqual({ url, tokens });
  });

  it('rejects a foreign URL, extra keys, bad tokens and oversized tokens', () => {
    const bad = (v: unknown) => figmaImportRunInputSchema.safeParse(v).success;
    expect(bad({ url: url.replace('figma.com', 'figma.com.evil.com') })).toBe(false);
    expect(bad({ url, kind: 'x' })).toBe(false);
    expect(bad({ url, tokens: { color: { primary: 1 } } })).toBe(false);
    const big = { color: { primary: 'x'.repeat(FIGMA_LIMITS.maxTokensJsonChars) } };
    expect(bad({ url, tokens: big })).toBe(false);
  });
});

describe('figma run kind and event', () => {
  it('adds figma_import', () => {
    expect(RUN_KINDS).toContain('figma_import');
  });

  it('figma_section_mapped carries an index and a target only', () => {
    const e = { type: 'figma_section_mapped', index: 2, target: 'Hero' };
    expect(runEventSchema.parse(e)).toEqual(e);
    expect(runEventSchema.parse({ ...e, target: 'custom' })).toMatchObject({ target: 'custom' });
    expect(runEventSchema.safeParse({ ...e, index: -1 }).success).toBe(false);
    expect(runEventSchema.safeParse({ ...e, index: 1.5 }).success).toBe(false);
    expect(runEventSchema.safeParse({ ...e, target: '' }).success).toBe(false);
    expect(runEventSchema.safeParse({ ...e, target: 'x'.repeat(101) }).success).toBe(false);
    // Unknown keys (e.g. Figma text) are stripped, never stored.
    expect(runEventSchema.parse({ ...e, text: 'secret copy' })).toEqual(e);
  });
});

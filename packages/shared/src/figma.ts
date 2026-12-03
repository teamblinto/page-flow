// Figma import (D29): the URL rule, fixed hosts and limits, Zod schemas for the Figma REST answers the worker reads,
// and the normalised design the fetch step (P14.2) hands to the mapping step (P14.3).
// Every Figma answer is untrusted: the schemas accept and drop keys they do not name (Figma adds fields), but every
// field we use is typed and capped. Nothing here logs.
import { z } from 'zod';

/** The only host the worker sends a Figma token to. */
export const FIGMA_API_BASE = 'https://api.figma.com';

/**
 * Hosts that render and image-fill URLs may point at. Exact host match only, `https:` only, no redirects followed.
 * The list is confirmed by the live smoke and the recorded fixtures (P14.5); a URL on any other host is not fetched.
 */
export const FIGMA_DOWNLOAD_HOSTS = [
  'figma-alpha-api.s3.us-west-2.amazonaws.com',
  's3-alpha-sig.figma.com',
  // Image fills also come from here (seen live 2026-12-02).
  'blobs.figma.com',
] as const;

/** D29c caps. */
export const FIGMA_LIMITS = {
  requestTimeoutMs: 30_000,
  importTimeoutMs: 180_000,
  maxJsonBytes: 20 * 1024 * 1024,
  maxImages: 30,
  maxImageBytes: 20 * 1024 * 1024,
  maxSections: 12,
  maxRetryAfterSec: 60,
  max429Retries: 3,
  maxTokensJsonChars: 65_536,
} as const;

/** Caps on a node tree, checked before Zod walks it so a hostile answer cannot exhaust the stack. */
export const FIGMA_NODE_LIMITS = { maxDepth: 64, maxNodes: 20_000 } as const;

/**
 * The Figma token is stored as a provider key (`user_provider_keys`, BYOK crypto) under this name. It is deliberately
 * not in `AI_PROVIDERS`, so no model can ever be built with it.
 */
export const FIGMA_TOKEN_PROVIDER = 'figma';

/** `figma_cache.kind`: which Figma answer a cached body is. */
export const FIGMA_CACHE_KINDS = [
  'nodes',
  'styles',
  'variables',
  'image_fills',
  'renders',
] as const;
export type FigmaCacheKind = (typeof FIGMA_CACHE_KINDS)[number];

const FIGMA_URL_MAX = 2048;
const FIGMA_KEY_RE = /^[A-Za-z0-9]{10,128}$/;
const NODE_ID_PARAM_RE = /^(\d{1,12})[-:](\d{1,12})$/;
const FIGMA_URL_PREFIXES = ['https://www.figma.com/', 'https://figma.com/'];
const FIGMA_HOSTS = new Set(['www.figma.com', 'figma.com']);
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

export type FigmaUrl = { fileKey: string; branchKey?: string; nodeId: string };

/**
 * D29b. Accepts only a design frame URL on figma.com:
 * `https://[www.]figma.com/design/<fileKey>/<name>?node-id=<a-b>`, `/file/<fileKey>/<name>`, or
 * `/design/<fileKey>/branch/<branchKey>/<name>`. `node-id` (`a-b` or `a:b`, URL-decoded) is required and returned as `a:b`.
 * Anything else (other hosts or schemes, a port, userinfo, FigJam/Slides/Make/prototype paths) is null, so a
 * user-supplied host is never fetched.
 */
export function parseFigmaUrl(url: string): FigmaUrl | null {
  if (typeof url !== 'string' || url.length > FIGMA_URL_MAX) return null;
  // The raw prefix check refuses what URL parsing would normalise away: `:443`, `\`, case, leading spaces.
  if (!FIGMA_URL_PREFIXES.some((p) => url.startsWith(p))) return null;
  if (/[\s\\]/.test(url) || [...url].some((c) => c.charCodeAt(0) < 0x20 || c === '\x7f'))
    return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || !FIGMA_HOSTS.has(u.hostname) || u.port !== '') return null;
  if (u.username !== '' || u.password !== '') return null;

  const parts = u.pathname.split('/').slice(1);
  let fileKey: string | undefined;
  let branchKey: string | undefined;
  if (parts.length === 3 && (parts[0] === 'design' || parts[0] === 'file')) {
    fileKey = parts[1];
  } else if (parts.length === 5 && parts[0] === 'design' && parts[2] === 'branch') {
    fileKey = parts[1];
    branchKey = parts[3];
  } else {
    return null;
  }
  const name = parts[parts.length - 1];
  if (!fileKey || !FIGMA_KEY_RE.test(fileKey) || !name) return null;
  if (branchKey !== undefined && !FIGMA_KEY_RE.test(branchKey)) return null;

  const ids = u.searchParams.getAll('node-id');
  if (ids.length !== 1) return null;
  const m = NODE_ID_PARAM_RE.exec(ids[0]!);
  if (!m) return null;
  const nodeId = `${m[1]}:${m[2]}`;
  return branchKey ? { fileKey, branchKey, nodeId } : { fileKey, nodeId };
}

/**
 * `assets.path` of a `figma` asset: a marker, not a file path (no raw file is kept, D29e). The colon means it can never
 * resolve under `raw/`; code that reads raw bytes refuses `source = 'figma'` rows.
 */
export const FIGMA_ASSET_PATH_RE = /^figma:[A-Za-z0-9]{10,128}\/[A-Za-z0-9_-]{1,128}$/;
/** `ref` is the image fill ref, or `'render'` for the frame render. */
export const figmaAssetPath = (fileKey: string, ref: string): string => `figma:${fileKey}/${ref}`;

/** Figma's rule: a branch URL is read through the branch key. */
export const figmaApiFileKey = (parsed: FigmaUrl): string => parsed.branchKey ?? parsed.fileKey;

/**
 * Counts nodes and depth of a raw node tree (`children` arrays), iteratively. Stops as soon as either cap is passed,
 * so the result is then only "over the cap". The root has depth 1.
 */
export function countFigmaNodes(
  root: unknown,
  limits: { maxDepth: number; maxNodes: number } = FIGMA_NODE_LIMITS,
): { count: number; depth: number } {
  let count = 0;
  let depth = 0;
  const stack: [unknown, number][] = [[root, 1]];
  while (stack.length) {
    const [node, d] = stack.pop()!;
    count++;
    if (d > depth) depth = d;
    if (count > limits.maxNodes || depth > limits.maxDepth) break;
    const children =
      node && typeof node === 'object' ? (node as { children?: unknown }).children : undefined;
    if (Array.isArray(children)) for (const c of children) stack.push([c, d + 1]);
  }
  return { count, depth };
}

// ---- Figma REST answers (only the fields the worker reads) ----

const figmaKey = z.string().regex(FIGMA_KEY_RE);
const figmaId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[\x21-\x7e]+$/);
const figmaName = z.string().max(1024);
const unit = z.number().min(0).max(1);
const finite = z.number().finite();
const urlString = z.string().max(FIGMA_URL_MAX);
const capRecord = <V extends z.ZodType>(key: z.ZodType<string>, value: V, max: number) =>
  z.record(key, value).refine((r) => Object.keys(r).length <= max, `more than ${max} entries`);

export const figmaColorSchema = z.object({ r: unit, g: unit, b: unit, a: unit });
export const figmaRectSchema = z.object({ x: finite, y: finite, width: finite, height: finite });
export const figmaPaintSchema = z.object({
  type: z.string().min(1).max(64),
  visible: z.boolean().optional(),
  color: figmaColorSchema.optional(),
  opacity: unit.optional(),
  imageRef: z.string().max(128).nullable().optional(),
});
export type FigmaPaint = z.infer<typeof figmaPaintSchema>;
export const figmaTypeStyleSchema = z.object({
  fontFamily: z.string().max(200).optional(),
  fontSize: finite.optional(),
  fontWeight: finite.optional(),
  lineHeightPx: finite.optional(),
  letterSpacing: finite.optional(),
  textAlignHorizontal: z.string().max(32).optional(),
  textCase: z.string().max(32).optional(),
  textDecoration: z.string().max(32).optional(),
  italic: z.boolean().optional(),
});

const enumish = z.string().max(64).optional();
const num = finite.optional();
/** Layout and paint fields the section code generator reads (codegen.ts); all optional, unknown values are ignored. */
export const figmaLayoutSchema = z.object({
  layoutMode: enumish,
  layoutWrap: enumish,
  layoutPositioning: enumish,
  layoutSizingHorizontal: enumish,
  layoutSizingVertical: enumish,
  primaryAxisAlignItems: enumish,
  counterAxisAlignItems: enumish,
  paddingLeft: num,
  paddingRight: num,
  paddingTop: num,
  paddingBottom: num,
  itemSpacing: num,
  counterAxisSpacing: num,
  minWidth: num.nullable(),
  maxWidth: num.nullable(),
  minHeight: num.nullable(),
  gridColumnCount: num,
  gridRowGap: num,
  gridColumnGap: num,
  gridColumnsSizing: z.string().max(500).optional(),
  gridColumnAnchorIndex: num,
  gridRowAnchorIndex: num,
  gridColumnSpan: num,
  gridRowSpan: num,
  strokes: z.array(figmaPaintSchema).max(100).optional(),
  strokeWeight: num,
  individualStrokeWeights: z
    .object({ top: finite, right: finite, bottom: finite, left: finite })
    .optional(),
  strokeDashes: z.array(finite).max(16).optional(),
  cornerRadius: num,
  rectangleCornerRadii: z.array(finite).length(4).optional(),
  effects: z
    .array(
      z.object({
        type: z.string().max(64),
        visible: z.boolean().optional(),
        color: figmaColorSchema.optional(),
        offset: z.object({ x: finite, y: finite }).optional(),
        radius: num,
        spread: num,
      }),
    )
    .max(32)
    .optional(),
  opacity: unit.optional(),
  clipsContent: z.boolean().optional(),
  /** Radians, clockwise on screen; `size` is the unrotated size (the bounding box is the rotated one). */
  rotation: num,
  size: z.object({ x: finite, y: finite }).optional(),
  /** Only with `geometry=paths` on the nodes call: SVG path data in the node's own coordinates. */
  fillGeometry: z
    .array(z.object({ path: z.string().max(100_000), windingRule: z.string().max(16).optional() }))
    .max(50)
    .optional(),
  strokeGeometry: z
    .array(z.object({ path: z.string().max(100_000), windingRule: z.string().max(16).optional() }))
    .max(50)
    .optional(),
});
export type FigmaLayout = z.infer<typeof figmaLayoutSchema>;

export type FigmaNode = {
  id: string;
  name: string;
  type: string;
  visible?: boolean | undefined;
  children?: FigmaNode[] | undefined;
  characters?: string | undefined;
  absoluteBoundingBox?: z.infer<typeof figmaRectSchema> | null | undefined;
  fills?: FigmaPaint[] | undefined;
  style?: z.infer<typeof figmaTypeStyleSchema> | undefined;
  styles?: Record<string, string> | undefined;
} & FigmaLayout;

/** One node of the tree. Recursive; use it only behind `countFigmaNodes`, as `figmaNodesResponseSchema` does. */
export const figmaNodeSchema: z.ZodType<FigmaNode> = z.object({
  id: figmaId,
  name: figmaName,
  type: z.string().min(1).max(64),
  visible: z.boolean().optional(),
  get children() {
    return z.array(figmaNodeSchema).optional();
  },
  characters: z.string().max(50_000).optional(),
  absoluteBoundingBox: figmaRectSchema.nullable().optional(),
  fills: z.array(figmaPaintSchema).max(100).optional(),
  style: figmaTypeStyleSchema.optional(),
  styles: capRecord(z.string().max(64), z.string().max(256), 16).optional(),
  ...figmaLayoutSchema.shape,
});

const figmaNodesInner = z.object({
  name: figmaName,
  version: z.string().min(1).max(128),
  nodes: capRecord(figmaId, z.object({ document: figmaNodeSchema }).nullable(), 50),
});

/** `GET /v1/files/:key/nodes?ids=`: the first call of every import; its `version` keys the cache (D29d). Depth and node count are capped (FIGMA_NODE_LIMITS) before the tree is parsed. */
export const figmaNodesResponseSchema = z
  .unknown()
  .superRefine((v, ctx) => {
    const nodes =
      v && typeof v === 'object' ? (v as { nodes?: unknown }).nodes : (undefined as unknown);
    if (!nodes || typeof nodes !== 'object') return; // the inner schema reports the shape
    let total = 0;
    for (const entry of Object.values(nodes as Record<string, unknown>)) {
      const doc =
        entry && typeof entry === 'object' ? (entry as { document?: unknown }).document : undefined;
      const { count, depth } = countFigmaNodes(doc, {
        maxDepth: FIGMA_NODE_LIMITS.maxDepth,
        maxNodes: FIGMA_NODE_LIMITS.maxNodes - total,
      });
      total += count;
      if (depth > FIGMA_NODE_LIMITS.maxDepth) {
        ctx.addIssue({ code: 'custom', message: 'node tree too deep' });
        return;
      }
      if (total > FIGMA_NODE_LIMITS.maxNodes) {
        ctx.addIssue({ code: 'custom', message: 'too many nodes' });
        return;
      }
    }
  })
  .pipe(figmaNodesInner);
export type FigmaNodesResponse = z.infer<typeof figmaNodesInner>;

/** `GET /v1/images/:key?ids=&format=png`: node id → temporary render URL (null when Figma could not render it). */
export const figmaRendersResponseSchema = z.object({
  err: z.string().max(1024).nullable(),
  images: capRecord(figmaId, urlString.nullable(), 50),
});
export type FigmaRendersResponse = z.infer<typeof figmaRendersResponseSchema>;

/** `GET /v1/files/:key/images`: image fill ref → temporary download URL. */
export const figmaImageFillsResponseSchema = z.object({
  error: z.boolean(),
  status: z.number().int().optional(),
  meta: z.object({ images: capRecord(z.string().min(1).max(128), urlString, 5_000) }),
});
export type FigmaImageFillsResponse = z.infer<typeof figmaImageFillsResponseSchema>;

/** `GET /v1/files/:key/styles`. */
export const figmaStylesResponseSchema = z.object({
  meta: z.object({
    styles: z
      .array(
        z.object({
          key: z.string().min(1).max(128),
          node_id: figmaId,
          style_type: z.enum(['FILL', 'TEXT', 'EFFECT', 'GRID']),
          name: figmaName,
          description: z.string().max(5_000).optional(),
        }),
      )
      .max(5_000),
  }),
});
export type FigmaStylesResponse = z.infer<typeof figmaStylesResponseSchema>;

/** `GET /v1/files/:key/variables/local` (Enterprise only; a 403 falls back to styles, D29c). */
export const figmaLocalVariablesResponseSchema = z.object({
  meta: z.object({
    variables: capRecord(
      figmaId,
      z.object({
        id: figmaId,
        name: figmaName,
        resolvedType: z.string().min(1).max(32),
        valuesByMode: capRecord(figmaId, z.unknown(), 64),
        variableCollectionId: figmaId,
      }),
      10_000,
    ),
    variableCollections: capRecord(
      figmaId,
      z.object({
        id: figmaId,
        name: figmaName,
        defaultModeId: figmaId,
        modes: z.array(z.object({ modeId: figmaId, name: figmaName })).max(64),
      }),
      1_000,
    ),
  }),
});
export type FigmaLocalVariablesResponse = z.infer<typeof figmaLocalVariablesResponseSchema>;

/** `GET /v1/me`: the token check. The email Figma returns is dropped. */
export const figmaMeResponseSchema = z.object({
  id: z.string().min(1).max(128),
  handle: z.string().max(256).optional(),
});
export type FigmaMeResponse = z.infer<typeof figmaMeResponseSchema>;

// ---- The normalised design (P14.2 produces, P14.3 consumes). Our own shape: strict. ----

const boxSchema = z.strictObject({
  x: finite,
  y: finite,
  width: finite.nonnegative(),
  height: finite.nonnegative(),
});
const label = z.string().max(200);

export const figmaSectionSchema = z.strictObject({
  index: z
    .number()
    .int()
    .min(0)
    .max(FIGMA_LIMITS.maxSections - 1),
  nodeId: figmaId,
  name: label,
  box: boxSchema,
  texts: z
    .array(
      z.strictObject({
        nodeId: figmaId,
        name: label,
        characters: z.string().max(5_000),
        fontSize: finite.positive().optional(),
        fontWeight: finite.positive().optional(),
      }),
    )
    .max(200),
  imageRefs: z.array(z.string().min(1).max(128)).max(30),
  childCount: z.number().int().nonnegative(),
});
export type FigmaSection = z.infer<typeof figmaSectionSchema>;

export const figmaDesignSchema = z.strictObject({
  fileKey: figmaKey,
  nodeId: z.string().regex(/^\d{1,12}:\d{1,12}$/),
  version: z.string().min(1).max(128),
  frame: z.strictObject({
    name: label,
    width: finite.nonnegative(),
    height: finite.nonnegative(),
  }),
  sections: z.array(figmaSectionSchema).min(1).max(FIGMA_LIMITS.maxSections),
  colors: z
    .array(
      z.strictObject({
        name: label.optional(),
        hex: z.string().regex(HEX_COLOR_RE),
        source: z.enum(['variable', 'style', 'fill']),
      }),
    )
    .max(64),
  textStyles: z
    .array(
      z.strictObject({
        name: label.optional(),
        fontFamily: z.string().min(1).max(100),
        fontSize: finite.positive(),
        fontWeight: finite.positive(),
        lineHeightPx: finite.positive().optional(),
      }),
    )
    .max(32),
  images: z
    .array(
      z.strictObject({
        ref: z.string().min(1).max(128),
        nodeId: figmaId,
        sectionIndex: z.number().int().min(0).nullable(),
        role: z.enum(['render', 'fill']),
      }),
    )
    .max(FIGMA_LIMITS.maxImages),
});
export type FigmaDesign = z.infer<typeof figmaDesignSchema>;

/** Stored in `figma_imports.mapping`: per section, the kit component it became or `custom` (built later, D29g). */
export const figmaMappingSchema = z.strictObject({
  sections: z
    .array(
      z.strictObject({
        index: z
          .number()
          .int()
          .min(0)
          .max(FIGMA_LIMITS.maxSections - 1),
        nodeId: figmaId,
        name: label,
        target: z.discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('kit'), component: z.string().min(1).max(100) }),
          z.strictObject({ kind: z.literal('custom') }),
        ]),
      }),
    )
    .min(1)
    .max(FIGMA_LIMITS.maxSections)
    .refine((s) => new Set(s.map((x) => x.index)).size === s.length, 'duplicate section index'),
});
export type FigmaMapping = z.infer<typeof figmaMappingSchema>;

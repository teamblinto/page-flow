import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { FIGMA_LIMITS, parseFigmaUrl } from './figma.js';

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

export const RUN_KINDS = ['intake', 'plan', 'generate', 'edit', 'figma_import'] as const;
export type RunKind = (typeof RUN_KINDS)[number];
export const RUN_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const MODEL_ROLES = ['fast', 'vision', 'planner', 'coder'] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];
/** Ascending privilege. */
export const PROJECT_ROLES = ['viewer', 'member', 'admin'] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];
/** Providers the worker can build a model for (`buildModel`). The admin CLI accepts only these. */
export const AI_PROVIDERS = {
  anthropic: { imageInput: true },
  openai: { imageInput: true },
} as const;
export type AiProvider = keyof typeof AI_PROVIDERS;
export const VERSION_SOURCES = ['generate', 'ai_run', 'manual', 'restore'] as const;
export type VersionSource = (typeof VERSION_SOURCES)[number];

export const runEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('status'), status: z.enum(RUN_STATUSES) }),
  z.object({ type: z.literal('text_delta'), delta: z.string() }),
  z.object({
    type: z.literal('tool_call'),
    toolCallId: z.string(),
    name: z.string(),
    input: z.unknown(),
  }),
  z.object({
    type: z.literal('tool_result'),
    toolCallId: z.string(),
    output: z.unknown(),
    isError: z.boolean().optional(),
  }),
  z.object({ type: z.literal('file_diff'), path: z.string(), diff: z.string() }),
  z.object({ type: z.literal('check_result'), ok: z.boolean(), errors: z.array(z.string()) }),
  z.object({ type: z.literal('version_created'), versionId: z.string(), number: z.number().int() }),
  // D19: `token` is '<group>.<name>', e.g. 'color.primary'; `original` is the brand colour.
  z.object({
    type: z.literal('contrast_adjusted'),
    token: z.string().min(1).max(201),
    original: z.string().regex(HEX_COLOR_RE),
    adjusted: z.string().regex(HEX_COLOR_RE),
    ratioBefore: z.number().positive(),
    ratioAfter: z.number().positive(),
  }),
  z.object({
    type: z.literal('contrast_fallback'),
    token: z.string().min(1).max(201),
    original: z.string().regex(HEX_COLOR_RE),
    fallback: z.string().regex(HEX_COLOR_RE),
  }),
  // Whose API key a model call uses: the run creator's own (`user`) or the worker env's (`server`). Never the key.
  z.object({
    type: z.literal('key_source'),
    provider: z.string().max(64),
    source: z.enum(['user', 'server']),
  }),
  // D29: which kit component (or 'custom') a Figma section became. No Figma text or names.
  z.object({
    type: z.literal('figma_section_mapped'),
    index: z.number().int().min(0),
    target: z.string().min(1).max(100),
  }),
  z.object({ type: z.literal('error'), message: z.string() }),
  z.object({ type: z.literal('done') }),
]);
export type RunEvent = z.infer<typeof runEventSchema>;

export const JOBS = {
  run: 'run',
  sandboxStart: 'sandbox-start',
  previewBuild: 'preview-build',
  githubSync: 'github-sync',
  repoCreate: 'repo-create',
  alerts: 'alerts',
  workspaceReset: 'workspace-reset',
  assetProcess: 'asset-process',
  prune: 'prune',
} as const;
export type JobName = (typeof JOBS)[keyof typeof JOBS];
export type JobPayloads = {
  run: { runId: string };
  'sandbox-start': { projectId: string };
  'preview-build': { projectId: string; versionId: string };
  'github-sync': { projectId: string };
  'repo-create': { projectId: string };
  alerts: Record<string, never>;
  'workspace-reset': WorkspaceResetPayload;
  'asset-process': AssetProcessPayload;
  prune: Record<string, never>;
};
export const workspaceResetPayloadSchema = z.object({ projectId: z.uuid() });
export type WorkspaceResetPayload = z.infer<typeof workspaceResetPayloadSchema>;
export const assetProcessPayloadSchema = z.object({ projectId: z.uuid(), assetId: z.uuid() });
export type AssetProcessPayload = z.infer<typeof assetProcessPayloadSchema>;

export const ASSET_STATUSES = ['pending', 'ready', 'failed'] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];
/** `upload`: raw file under ASSETS_DIR/raw. `figma` (D29e): downloaded and processed by the worker, no raw file kept. */
export const ASSET_SOURCES = ['upload', 'figma'] as const;
export type AssetSource = (typeof ASSET_SOURCES)[number];

/** Manifest folder for processed images (D20): `public/assets/<processed_hash>.<ext>`. */
export const ASSETS_MANIFEST_PREFIX = 'public/assets/';
/** The types `asset-process` may mark `ready` with a `processed_hash`, and the file extension of each (D20). */
export const PROCESSED_IMAGE_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
} as const satisfies Record<string, string>;
export type ProcessedImageMime = keyof typeof PROCESSED_IMAGE_EXT;
/** sha256 hex, as `processed_hash` and every manifest value. */
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Every `/assets/<sha256>.<ext>` reference in source text, `<ext>` from PROCESSED_IMAGE_EXT, deduplicated by
 * hash and extension (D24). Vite serves `public/assets/` at `/assets/`, so this is how code names an upload.
 */
export function assetRefs(text: string): { hash: string; ext: string }[] {
  const exts = Object.values(PROCESSED_IMAGE_EXT).join('|');
  const re = new RegExp(String.raw`/assets/([0-9a-f]{64})\.(${exts})(?![A-Za-z0-9_])`, 'g');
  const seen = new Map<string, { hash: string; ext: string }>();
  for (const m of text.matchAll(re)) seen.set(`${m[1]}.${m[2]}`, { hash: m[1]!, ext: m[2]! });
  return [...seen.values()];
}

/** `project_state.dev_slot` (D26): `pending` while web waits for `sandbox-start`, then its answer. */
export const DEV_SLOT_STATUSES = ['pending', 'dev', 'built'] as const;
export type DevSlotStatus = (typeof DEV_SLOT_STATUSES)[number];
/** `POST /api/projects/:id/sandbox/session` answer (D26). */
export type SandboxSessionResponse = { mode: 'dev' | 'built'; iframeUrl: string; authUrl: string };

/** Body fields of `POST /api/projects/:id/runs` with `kind: 'intake'`; stored in `runs.input`. */
export const intakeRunInputSchema = z
  .strictObject({
    text: z.string().trim().max(50_000).optional(),
    assetIds: z.array(z.uuid()).max(20).optional(),
  })
  .refine((v) => !!v.text || !!v.assetIds?.length, 'text or at least one asset is required');
export type IntakeRunInput = z.infer<typeof intakeRunInputSchema>;

/** One upload's extracted text, as the intake image's `parse` command prints it. */
export const parsedDocSchema = z.strictObject({
  assetId: z.uuid(),
  kind: z.enum(['pdf', 'docx', 'image', 'text']),
  text: z.string().max(1_000_000),
  truncated: z.boolean(),
  meta: z
    .strictObject({
      pages: z.int().nonnegative().optional(),
      width: z.int().nonnegative().optional(),
      height: z.int().nonnegative().optional(),
    })
    .optional(),
});
export type ParsedDoc = z.infer<typeof parsedDocSchema>;

/** D6. A new version adds a new literal plus an upgrade function; v1 is never changed. */
export const PAGE_BRIEF_SCHEMA_VERSION = 1;
const str = (max: number) => z.string().trim().min(1).max(max);
const list = <T extends z.ZodType>(item: T, max: number) => z.array(item).max(max).default([]);
// Only schemes that cannot run script; no whitespace or control characters, which browsers strip to reveal one.
const CTA_HREF_RE =
  // eslint-disable-next-line no-control-regex -- the class exists to reject control characters
  /^(?:https?:\/\/[^\s\x00-\x1f]+|mailto:[^\s\x00-\x1f]+|tel:[^\s\x00-\x1f]+|#[^\s\x00-\x1f]*)$/i;

export const pageBriefSchema = z.strictObject({
  schemaVersion: z.literal(PAGE_BRIEF_SCHEMA_VERSION),
  businessName: str(200),
  summary: str(2000),
  /** The one action the page must drive. */
  goal: str(500),
  audience: z.string().max(1000).optional(),
  tone: z.string().max(300).optional(),
  primaryCta: z
    .strictObject({ label: str(60), href: z.string().max(2048).regex(CTA_HREF_RE).optional() })
    .optional(),
  keyMessages: list(str(500), 12),
  offerings: list(z.strictObject({ name: str(200), description: z.string().max(1000) }), 20),
  proof: list(
    z.strictObject({
      kind: z.enum(['testimonial', 'stat', 'logo', 'award', 'other']),
      text: str(1000),
      attribution: z.string().max(200).optional(),
    }),
    20,
  ),
  faqs: list(z.strictObject({ question: str(300), answer: str(2000) }), 20),
  constraints: list(str(500), 20),
  /** Gaps intake could not fill. */
  openQuestions: list(str(500), 20),
  assetIds: list(z.uuid(), 50),
  brand: z
    .strictObject({
      colors: list(z.string().regex(HEX_COLOR_RE), 8),
      fonts: list(str(100), 4),
      logoAssetId: z.uuid().optional(),
    })
    .optional(),
});
export type PageBrief = z.infer<typeof pageBriefSchema>;

/** Exact semver (semver.org core + prerelease); no ranges, no `v`, no `latest`. No `+build`: Docker tags cannot hold `+`. */
export const KIT_VERSION_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;
export const kitVersionSchema = z.string().max(128).regex(KIT_VERSION_RE);

export const catalogComponentSchema = z.object({
  name: z.string().min(1),
  whenToUse: z.string(),
  /** JSON Schema draft 2020-12 from `z.toJSONSchema`; consumers convert it with `z.fromJSONSchema`. */
  propsSchema: z.record(z.string(), z.unknown()),
  exampleProps: z.unknown(),
});
export type CatalogComponent = z.infer<typeof catalogComponentSchema>;

export const catalogSchema = z.object({
  kitVersion: kitVersionSchema,
  components: z
    .array(catalogComponentSchema)
    .refine((cs) => new Set(cs.map((c) => c.name)).size === cs.length, 'duplicate component name'),
});
export type Catalog = z.infer<typeof catalogSchema>;

/** The kit's `tokens.json`: group → token name → CSS value, e.g. `{ color: { primary: '#0a84ff' } }`. */
export const themeTokensSchema = z.record(z.string(), z.record(z.string(), z.string()));
export type ThemeTokens = z.infer<typeof themeTokensSchema>;

/** `runs.input` of a `figma_import` run (D29b). `tokens` is the token-plugin export, pasted in the import form. */
export const figmaImportRunInputSchema = z.strictObject({
  url: z
    .string()
    .max(2048)
    .refine((u) => parseFigmaUrl(u) !== null, 'not a Figma design frame URL'),
  tokens: themeTokensSchema
    .refine(
      (t) => JSON.stringify(t).length <= FIGMA_LIMITS.maxTokensJsonChars,
      `tokens JSON over ${FIGMA_LIMITS.maxTokensJsonChars} chars`,
    )
    .optional(),
});
export type FigmaImportRunInput = z.infer<typeof figmaImportRunInputSchema>;

/** `/assets/<sha256>.<ext>` and nothing else: the path a page uses for a ready image (D24). */
const assetPathSchema = z
  .string()
  .max(80)
  .refine((p) => {
    const [ref, ...more] = assetRefs(p);
    return (
      ref !== undefined &&
      more.length === 0 &&
      SHA256_HEX_RE.test(ref.hash) &&
      p === `/assets/${ref.hash}.${ref.ext}`
    );
  }, 'not an /assets/<sha256>.<ext> path');

const sectionIndexSchema = z
  .number()
  .int()
  .min(0)
  .max(FIGMA_LIMITS.maxSections - 1);

/**
 * `figma_imports.custom_sections` (D29g): what the follow-up edit run needs per custom section, written by the
 * import run from the design it fetched, so the follow-up never depends on the pruned `figma_cache`. Texts are capped
 * as in `figmaSectionSchema`; component and file names are derived from `index` when the run is queued.
 */
export const figmaCustomSectionsSchema = z
  .array(
    z.strictObject({
      index: sectionIndexSchema,
      /** The kit section it follows: its position among the page's kit sections and its component; null = first. */
      insertAfter: z
        .strictObject({ position: sectionIndexSchema, component: z.string().min(1).max(100) })
        .nullable(),
      width: z.number().int().nonnegative(),
      height: z.number().int().nonnegative(),
      texts: z.array(z.string().max(5_000)).max(200),
      images: z.array(assetPathSchema).max(FIGMA_LIMITS.maxImages),
      /** The section translated from the design by codegen.ts; the follow-up writes it as is. */
      code: z.string().max(200_000).optional(),
    }),
  )
  .max(FIGMA_LIMITS.maxSections)
  .refine((s) => new Set(s.map((x) => x.index)).size === s.length, 'duplicate section index');
export type FigmaCustomSections = z.infer<typeof figmaCustomSectionsSchema>;

/** D6 pattern: a new version adds a new literal plus an upgrade function; v1 is never changed. */
export const PAGE_SPEC_SCHEMA_VERSION = 1;

/** One section: a kit component name and its props, validated later against that component's `propsSchema`. */
export const PAGE_SPEC_MAX_PROPS_JSON = 20_000;
const jsonLength = (v: unknown): number => {
  try {
    return JSON.stringify(v)?.length ?? Infinity;
  } catch {
    return Infinity; // cycles or BigInt cannot be stored as jsonb
  }
};
export const pageSpecSectionSchema = z.strictObject({
  component: z.string().min(1).max(100),
  props: z
    .unknown()
    .refine((v) => v !== undefined, 'props is required')
    .refine(
      (v) => jsonLength(v) <= PAGE_SPEC_MAX_PROPS_JSON,
      `props JSON over ${PAGE_SPEC_MAX_PROPS_JSON} chars`,
    ),
});
export type PageSpecSection = z.infer<typeof pageSpecSectionSchema>;

/** `original` (D19) is the brand colour mapped onto this token, kept when `value` was contrast-adjusted or fell back to the kit default. */
export const specThemeTokenSchema = z.strictObject({
  value: z.string().min(1).max(500),
  original: z.string().regex(HEX_COLOR_RE).optional(),
});
export type SpecThemeToken = z.infer<typeof specThemeTokenSchema>;

/** Stored in `page_specs.plan`. `theme` mirrors `ThemeTokens` (group → token) and only holds tokens the plan sets; the rest stay the kit's. */
export const pageSpecSchema = z.strictObject({
  schemaVersion: z.literal(PAGE_SPEC_SCHEMA_VERSION),
  // Empty when every section of a Figma import is custom (built by the follow-up run, D29g).
  sections: z.array(pageSpecSectionSchema).max(30),
  theme: z
    .record(
      z.string().min(1).max(100),
      z
        .record(z.string().min(1).max(100), specThemeTokenSchema)
        .refine((g) => Object.keys(g).length <= 50, 'more than 50 tokens in a group'),
    )
    .refine((t) => Object.keys(t).length <= 10, 'more than 10 theme groups'),
});
export type PageSpec = z.infer<typeof pageSpecSchema>;

export const RUN_EVENTS_CHANNEL = 'run_events';
export const runEventNotifySchema = z.object({ runId: z.string(), seq: z.number().int() });
export type RunEventNotify = z.infer<typeof runEventNotifySchema>;

export const DEV_CONTAINER_IDLE_MS = 10 * 60_000;

export const SLUG_REGEX = /^(?=.{1,40}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function parsePreviewHost(
  host: string,
  rootDomain: string,
):
  { kind: 'dev'; slug: string } | { kind: 'preview'; slug: string; version: number | null } | null {
  const h = host.toLowerCase().replace(/:\d+$/, '');
  const root = rootDomain.toLowerCase();
  for (const kind of ['dev', 'preview'] as const) {
    const suffix = `.${kind}.${root}`;
    if (!h.endsWith(suffix)) continue;
    const label = h.slice(0, -suffix.length);
    if (kind === 'dev') return SLUG_REGEX.test(label) ? { kind, slug: label } : null;
    const m = /^(.+)--v([1-9]\d{0,8})$/.exec(label);
    const slug = m ? m[1]! : label;
    return SLUG_REGEX.test(slug) ? { kind, slug, version: m ? Number(m[2]) : null } : null;
  }
  return null;
}

// __Host- forbids a Domain attribute, so code on one preview host cannot plant a cookie that shadows ours on another.
export const PREVIEW_COOKIE = '__Host-pf_preview';
export const PREVIEW_TOKEN_PARAM = 'pf_token';
export const SHARE_TOKEN_PARAM = 'pf_share';

export type PreviewTokenPayload = { slug: string; sub: string; exp: number };

const hmac = (data: string, secret: string) => createHmac('sha256', secret).update(data).digest();

export function signPreviewToken(p: PreviewTokenPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify({ slug: p.slug, sub: p.sub, exp: p.exp })).toString(
    'base64url',
  );
  return `${body}.${hmac(body, secret).toString('base64url')}`;
}

export function verifyPreviewToken(
  token: string,
  secret: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): PreviewTokenPayload | null {
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined) return null;
  const expected = hmac(body, secret);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p: unknown = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    const parsed = z.object({ slug: z.string(), sub: z.string(), exp: z.number() }).safeParse(p);
    if (!parsed.success || parsed.data.exp <= nowSec) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function newOpaqueToken(): string {
  return randomBytes(32).toString('base64url');
}

export * from './provider-keys.js';
export * from './figma.js';

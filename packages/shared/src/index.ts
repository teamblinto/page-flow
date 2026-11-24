import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const RUN_KINDS = ['intake', 'plan', 'generate', 'edit'] as const;
export type RunKind = (typeof RUN_KINDS)[number];
export const RUN_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const MODEL_ROLES = ['fast', 'vision', 'planner', 'coder'] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];
/** Ascending privilege. */
export const PROJECT_ROLES = ['viewer', 'member', 'admin'] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];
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
};
export const workspaceResetPayloadSchema = z.object({ projectId: z.uuid() });
export type WorkspaceResetPayload = z.infer<typeof workspaceResetPayloadSchema>;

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

export const PREVIEW_COOKIE = 'pf_preview';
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

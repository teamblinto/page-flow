# Internal contracts

Names every package and app agrees on. `docs/architecture.md` is the source of truth for _why_; this file pins _what_.

## Layout

```
apps/web               Next.js 16 App Router: UI + REST API under /api (port 3000)
apps/worker            Plain Node process: pg-boss jobs, agent runs, Docker control, alerts
apps/preview-gateway   node:http server: access checks, static previews, dev-server proxy (port 8080)
packages/shared        Zod schemas, constants, token helpers (no I/O except node:crypto)
packages/db            Drizzle schema, client, migrations, scoped helpers
infra/                 Caddy, lp-runtime image (per kit version), intake-image/ (page-flow-intake), kits.json, project-template/, backup script
compose.yaml           The whole platform
Dockerfile             One multi-stage file; targets: web, worker, preview-gateway, migrate
```

Packages build with `tsc` to `dist/` (ESM, NodeNext). Import them as `@page-flow/shared` and `@page-flow/db`. TypeScript is pinned to 6.0.x (7.x has no JS API, which typescript-eslint, drizzle-kit and Next need). ESLint is pinned to 9.x (eslint-config-next plugins do not support 10 yet).

## @page-flow/shared

```ts
export const RUN_KINDS = ['intake', 'plan', 'generate', 'edit', 'figma_import'] as const;        // type RunKind; figma_import: D29
export const RUN_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;    // type RunStatus
export const MODEL_ROLES = ['fast', 'vision', 'planner', 'coder'] as const;                     // type ModelRole
export const PROJECT_ROLES = ['viewer', 'member', 'admin'] as const;                            // ascending; type ProjectRole
export const AI_PROVIDERS = { anthropic: { imageInput: true }, openai: { imageInput: true } } as const; // providers buildModel supports; type AiProvider
export const VERSION_SOURCES = ['generate', 'ai_run', 'manual', 'restore'] as const;            // type VersionSource

export const runEventSchema; // z.discriminatedUnion('type', ...)
//   status          { status: RunStatus }
//   text_delta      { delta: string }
//   tool_call       { toolCallId: string; name: string; input: unknown }
//   tool_result     { toolCallId: string; output: unknown; isError?: boolean }
//   file_diff       { path: string; diff: string }
//   check_result    { ok: boolean; errors: string[] }
//   version_created { versionId: string; number: number }
//   contrast_adjusted { token: string /* '<group>.<name>', 1-201 */; original: #rrggbb; adjusted: #rrggbb; ratioBefore: number > 0; ratioAfter: number > 0 } (D19)
//   contrast_fallback { token: string; original: #rrggbb; fallback: #rrggbb /* kit default value */ }                                              (D19)
//   key_source      { provider: string /* ≤64 */; source: 'user' | 'server' }  whose API key the run's model uses (BYOK); never the key
//   figma_section_mapped { index: int ≥ 0; target: string /* 1-100: kit component name or 'custom' */ }  (D29); never Figma text or names
//   error           { message: string }
//   done            {}
export type RunEvent;

export const JOBS = {
  run: 'run',                      // { runId: string }
  sandboxStart: 'sandbox-start',   // { projectId: string }
  previewBuild: 'preview-build',   // { projectId: string; versionId: string }
  githubSync: 'github-sync',       // { projectId: string }
  repoCreate: 'repo-create',       // { projectId: string }
  alerts: 'alerts',                // cron, {}
  workspaceReset: 'workspace-reset', // { projectId: string } — web, or a failed run whose own reset failed or lost the lease, asks the worker to rewrite the workspace from project_state.base_version_id
  assetProcess: 'asset-process',   // { projectId: string; assetId: string } — web enqueues it after storing a raw upload
  prune: 'prune',                  // cron daily, {} — worker; deletes run_events and preview builds older than 30 days (D12, D17)
} as const;
export type JobName = (typeof JOBS)[keyof typeof JOBS];
// Every job whose payload has projectId (sandbox-start, preview-build, github-sync, repo-create, workspace-reset,
// asset-process) loads the project first (loadProject in apps/worker/src/jobs/project.ts) and returns without a retry,
// logging only the id, when the id is not a uuid or the project is gone. `run` loads its run, then the project.
export type JobPayloads; // { 'run': { runId: string }; 'sandbox-start': { projectId: string }; ... } keyed by JOBS values
export const workspaceResetPayloadSchema; // z.object({ projectId: z.uuid() }); the worker parses the job data with it
export const assetProcessPayloadSchema;   // z.object({ projectId: z.uuid(), assetId: z.uuid() }); type AssetProcessPayload

export const ASSET_STATUSES = ['pending', 'ready', 'failed'] as const; // type AssetStatus; only 'ready' is listed or served
export const ASSET_SOURCES = ['upload', 'figma'] as const;              // type AssetSource; assets.source (D29e)
export const ASSETS_MANIFEST_PREFIX = 'public/assets/';                // manifest folder for processed images (D20)
export const PROCESSED_IMAGE_EXT;  // { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }; type ProcessedImageMime
                                   // the only processed_mime values that get a processed_hash, and the <ext> of public/assets/<hash>.<ext>
export const SHA256_HEX_RE;        // /^[0-9a-f]{64}$/: processed_hash and every manifest value
export function assetRefs(text: string): { hash: string; ext: string }[]; // every `/assets/<sha256>.<ext>` in text, ext from
                                   // PROCESSED_IMAGE_EXT, deduplicated (D24); what createVersion({ assetsFromSources }) scans for
export const DEV_SLOT_STATUSES = ['pending', 'dev', 'built'] as const; // type DevSlotStatus; project_state.dev_slot (D26)
export type SandboxSessionResponse = { mode: 'dev' | 'built'; iframeUrl: string; authUrl: string }; // POST .../sandbox/session

// Intake (D6, D15). All strict: unknown keys are rejected.
export const intakeRunInputSchema; // type IntakeRunInput = { text?: string /* trimmed, ≤50_000 */; assetIds?: string[] /* uuid, max 20 */ }
                                   // at least one of non-empty text or ≥1 asset. POST /api/projects/:id/runs with kind 'intake'
                                   // sends these fields next to `kind`; they are stored in runs.input (jsonb). Every assetId must be a
                                   // `ready` asset of that project, else 400 `invalid_assets` (one code for foreign and not-ready ids).
export const parsedDocSchema;      // type ParsedDoc = { assetId: uuid; kind: 'pdf'|'docx'|'image'|'text'; text: string;
                                   //   truncated: boolean; meta?: { pages?: int; width?: int; height?: int } }
export const PAGE_BRIEF_SCHEMA_VERSION = 1;
export const pageBriefSchema;      // type PageBrief; fields and limits in docs/architecture.md (D6). briefs.content holds it.

// Kit catalogue (D2). Parse catalog.json / tokens.json with these before use.
export const KIT_VERSION_RE;    // exact semver MAJOR.MINOR.PATCH[-prerelease]; no ranges, no 'v', no 'latest', no '+build' (Docker tags cannot hold '+')
export const kitVersionSchema;  // z.string().max(128).regex(KIT_VERSION_RE)
export const catalogComponentSchema; // type CatalogComponent
//   { name: string (non-empty); whenToUse: string;
//     propsSchema: Record<string, unknown>  // JSON Schema draft 2020-12 from z.toJSONSchema; must be a non-null object;
//                                           // consumers convert it with z.fromJSONSchema (no meta-schema check here)
//     exampleProps: unknown }
export const catalogSchema;     // type Catalog = { kitVersion: string /* kitVersionSchema */; components: CatalogComponent[] /* unique names */ }
export const themeTokensSchema; // type ThemeTokens = Record<group, Record<token, string>>, e.g. { color: { primary: '#0a84ff' } }

// Page spec (P4). All strict. page_specs.plan holds it; the plan run inserts it with status 'proposed'.
export const PAGE_SPEC_SCHEMA_VERSION = 1;
export const PAGE_SPEC_MAX_PROPS_JSON = 20_000;
export const pageSpecSectionSchema; // type PageSpecSection = { component: string /* 1-100, a Catalog component name */; props: unknown /* required;
                                    //   JSON ≤ PAGE_SPEC_MAX_PROPS_JSON chars; validated by the planner against that component's propsSchema */ }
export const specThemeTokenSchema;  // type SpecThemeToken = { value: string /* CSS value, 1-500 */; original?: string /* #rrggbb brand colour
                                    //   mapped onto this token, kept when value was contrast-adjusted or fell back (D19) */ }
export const pageSpecSchema;        // type PageSpec = { schemaVersion: 1; sections: PageSpecSection[] /* ordered, 1-30 */;
                                    //   theme: Record<group, Record<token, SpecThemeToken>> /* like ThemeTokens; ≤10 groups, ≤50 tokens each,
                                    //   names 1-100 chars; only tokens the plan sets,
                                    //   names from the kit's tokens.json; the rest stay the kit's */ }

export const RUN_EVENTS_CHANNEL = 'run_events';  // pg NOTIFY payload: JSON { runId, seq }

export const SLUG_REGEX;   // lowercase a-z0-9 and single hyphens, 1-40 chars, no leading/trailing '-', no '--'
export function parsePreviewHost(host: string, rootDomain: string):
  | { kind: 'dev'; slug: string }
  | { kind: 'preview'; slug: string; version: number | null }   // <slug>--v42.preview.<root> → version 42
  | null;                                                       // strips :port, case-insensitive

export const PREVIEW_COOKIE = '__Host-pf_preview';
export const PREVIEW_TOKEN_PARAM = 'pf_token';   // team-member token from /api/preview-auth
export const SHARE_TOKEN_PARAM = 'pf_share';     // client share link token
export type PreviewTokenPayload = { slug: string; sub: string; exp: number /* unix seconds */ };
export function signPreviewToken(p: PreviewTokenPayload, secret: string): string;   // base64url(json).base64url(HMAC-SHA256)
export function verifyPreviewToken(token: string, secret: string, nowSec?: number): PreviewTokenPayload | null; // timing-safe
export function hashToken(token: string): string;  // sha256 hex, stored in share_links.token_hash
export function newOpaqueToken(): string;          // 32 random bytes, base64url

// Bring-your-own provider keys (packages/shared/src/provider-keys.ts). See "Provider keys (BYOK)" below.
export const PROVIDER_KEY_VERSION = 1;              // the PROVIDER_KEY_SECRET version new rows are encrypted with
export type ProviderKeyRing = Record<number, Buffer>; // version -> 32-byte key; rotation adds a version
export type EncryptedProviderKey = { ciphertext: string; iv: string; authTag: string; keyVersion: number }; // base64 fields
export type ProviderKeyInfo = { provider: string; last4: string; updatedAt: string /* ISO */ }; // the only API shape of a saved key
export const providerKeySecretSchema; // z.string() -> Buffer: exactly 32 bytes, base64; issues never echo the value
export const providerApiKeySchema;    // trimmed printable ASCII without spaces, 20-512 chars; issues never echo the value
export function keyLast4(plaintext: string): string;
export function encryptProviderKey({ plaintext, userId, provider, secret: Buffer }): EncryptedProviderKey; // AES-256-GCM, random 96-bit IV
export class ProviderKeyDecryptError extends Error {} // one fixed message: 'a saved API key could not be decrypted'
export function decryptProviderKey(row: EncryptedProviderKey & { userId; provider }, ring: ProviderKeyRing): string; // throws ProviderKeyDecryptError

// Figma import (packages/shared/src/figma.ts, plus the run input in index.ts). See "Figma import (D29)" below.
export function parseFigmaUrl(url: string): FigmaUrl | null;   // type FigmaUrl = { fileKey; branchKey?; nodeId /* 'a:b' */ }
export function figmaApiFileKey(parsed: FigmaUrl): string;     // branchKey ?? fileKey
export const FIGMA_API_BASE = 'https://api.figma.com';
export const FIGMA_DOWNLOAD_HOSTS;  // ['figma-alpha-api.s3.us-west-2.amazonaws.com', 's3-alpha-sig.figma.com', 'blobs.figma.com'], exact host match
export const FIGMA_LIMITS;          // { requestTimeoutMs, importTimeoutMs, maxJsonBytes, maxImages, maxImageBytes, maxSections,
                                    //   maxRetryAfterSec, max429Retries, maxTokensJsonChars }
export const FIGMA_NODE_LIMITS;     // { maxDepth: 64, maxNodes: 20_000 }
export const FIGMA_TOKEN_PROVIDER = 'figma';  // user_provider_keys.provider of the Figma token; not in AI_PROVIDERS
export const FIGMA_CACHE_KINDS = ['nodes', 'styles', 'variables', 'image_fills', 'renders'] as const; // type FigmaCacheKind; 'nodes' is no longer written (the node tree is always fetched)
export const FIGMA_ASSET_PATH_RE;   // /^figma:[A-Za-z0-9]{10,128}\/[A-Za-z0-9_-]{1,128}$/
export function figmaAssetPath(fileKey: string, ref: string): string;  // 'figma:<fileKey>/<ref>', ref = image fill ref or 'render'
export function countFigmaNodes(root: unknown, limits?): { count: number; depth: number }; // iterative; stops past a cap
// Figma REST answers: accept and drop unknown keys, type and cap every field used.
export const figmaNodeSchema;                    // type FigmaNode (recursive): { id, name, type, visible?, children?, characters?,
                                                 //   absoluteBoundingBox? {x,y,width,height} | null, fills?: FigmaPaint[], style?, styles? }
export const figmaPaintSchema;                   // type FigmaPaint = { type; visible?; color? {r,g,b,a ∈ 0..1}; opacity?; imageRef? }
export const figmaNodesResponseSchema;           // GET /v1/files/:key/nodes?ids= → { name, version, nodes: Record<id, { document: FigmaNode } | null> }
                                                 //   depth and total node count are checked (FIGMA_NODE_LIMITS) before the tree is parsed
export const figmaRendersResponseSchema;         // GET /v1/images/:key → { err: string | null; images: Record<id, url | null> }
export const figmaImageFillsResponseSchema;      // GET /v1/files/:key/images → { error: boolean; status?; meta: { images: Record<ref, url> } }
export const figmaStylesResponseSchema;          // GET /v1/files/:key/styles → { meta: { styles: { key, node_id, style_type, name, description? }[] } }
export const figmaLocalVariablesResponseSchema;  // GET /v1/files/:key/variables/local → { meta: { variables, variableCollections } }
export const figmaMeResponseSchema;              // GET /v1/me → { id; handle? } (email dropped)
// Our own shapes: strict.
export const figmaDesignSchema;      // type FigmaDesign, P14.2 produces it, P14.3 consumes it (fields in "Figma import (D29)")
export const figmaSectionSchema;     // type FigmaSection
export const figmaMappingSchema;     // type FigmaMapping, stored in figma_imports.mapping
export const figmaCustomSectionsSchema; // type FigmaCustomSections, stored in figma_imports.custom_sections (D29g)
export const figmaImportRunInputSchema; // type FigmaImportRunInput = { url /* parseFigmaUrl ≠ null, ≤2048 */; tokens?: ThemeTokens /* JSON ≤ 65_536 chars */ }
```

## @page-flow/db

```ts
export function createDb(connectionString: string): { db: Db; pool: pg.Pool };  // drizzle node-postgres with schema
export type Db;
export * from './schema';   // tables below + Better Auth tables: user, session, account, verification
// tables: projects, projectMembers, projectState, assets, briefs, pageSpecs, messages,
//         runs, llmCalls, runEvents, versions, fileContents, githubRepos, deployments,
//         shareLinks, aiModels, modelRoles, auditLog, userProviderKeys, figmaImports, figmaCache
export class AccessDeniedError extends Error {}
export function getProjectRole(db, projectId, userId): Promise<ProjectRole | null>;
export function assertProjectAccess(db, { projectId, userId, minRole }): Promise<ProjectRole>; // throws AccessDeniedError
export function acquireProjectLease(db, { projectId, writer, ttlMs }): Promise<boolean>;
export function releaseProjectLease(db, { projectId, writer }): Promise<void>;
export function appendRunEvent(db, runId, event: RunEvent): Promise<number>; // next seq + pg_notify in one tx, returns seq
export function audit(db, { actorId, action, projectId?, data? }): Promise<void>;
// Appends a briefs row: `revision` when given, else the next free number. A writer that took the same number first
// makes the insert throw a unique violation (23505) on briefs_project_id_revision_uq.
export function appendBriefRevision(db, { projectId, content, createdBy: string | null, revision? }): Promise<{ id: string; revision: number }>;
// Inserts a page_specs row with status 'proposed' after re-parsing spec with pageSpecSchema. Throws, writing nothing, on an
// invalid spec or a briefId that is not a brief of projectId.
export function insertPageSpec(db, { projectId, briefId: string | null, spec: PageSpec }): Promise<{ id: string }>;
// Sum of llm_calls.cost_usd since 00:00 UTC today across runs whose created_by = userId; 0 when none (D8).
export function userSpendTodayUsd(db, userId: string): Promise<number>;
// Admin registry/member changes (D11). Each runs its write and one audit_log row in one tx: action 'model.change' or
// 'member.change', actor_id 'cli', data { actor, op, ... }. Refusals throw AdminError and write nothing.
export class AdminError extends Error {}
export type ModelRef = { provider: string; modelId: string };
export function addModel(db, { ...ModelRef, inputPricePerMtok, outputPricePerMtok, cachedInputPricePerMtok?, shutdownAt? }, actor): Promise<{ id: string }>; // disabled; provider must be in AI_PROVIDERS
export function setModelEnabled(db, ref: ModelRef, enabled: boolean, actor): Promise<void>;   // disable refused while a role maps to it
export function mapRole(db, role: ModelRole, ref: ModelRef, actor): Promise<void>;           // refused: disabled model, unsupported provider, vision without imageInput
export function addMember(db, { projectSlug, email, role: ProjectRole }, actor): Promise<void>; // upsert; demoting the last admin refused
export function removeMember(db, { projectSlug, email }, actor): Promise<void>;                // removing the last admin refused
// CLI: `pnpm --filter @page-flow/db admin <model:add|model:enable|model:disable|role:map|member:add|member:remove> [--actor <name>]`
// (packages/db/dist/cli/admin.js, needs DATABASE_URL).
//   model:add      --provider <p> --model <id> --input-price <usd/Mtok> --output-price <usd/Mtok> [--cached-input-price <usd/Mtok>] [--shutdown-at <ISO date>]
//   model:enable | model:disable  --provider <p> --model <id>
//   role:map       --role <fast|vision|planner|coder> --provider <p> --model <id>
//   member:add     --project <slug> --email <email> --role <viewer|member|admin>
//   member:remove  --project <slug> --email <email>
//   --actor defaults to the OS user and is stored in audit_log.data.actor.
// The only way to write a version (AI run, generate, restore). One tx: locks the project row, stores file_contents by
// sha256, manifest = latest version's manifest + files + assets − removed, parent = latest version, then sets
// project_state.base_version_id and dirty = false. Throws, writing nothing, if the project does not exist, a files key is
// under public/assets/ (text is never stored there), or an `assets` entry is not the processed_hash of a `ready` asset of
// this project whose processed_mime is in PROCESSED_IMAGE_EXT (VersionAssetError, one fixed message for every case). Each `assets` hash adds
// `public/assets/<hash>.<ext>` → `<hash>` (D20); entries already in the parent manifest carry forward until `removed`.
// D24: with `assetsFromSources: true` (generate and edit runs) the `public/assets/` entries are not carried forward but
// recomputed: every source file of the new manifest (parent's, minus removed, plus files) is scanned with assetRefs, and each
// reference must be a `ready` image of this project whose processed_mime has that extension (else VersionAssetError). Restore
// passes `assets` explicitly. Passing both throws. The edit run maps VersionAssetError to the fixed run error (UNKNOWN_ASSET_MESSAGE in
// apps/worker/src/jobs/run.ts) and resets the workspace; after a version is written it resets the workspace too (a failed
// reset enqueues `workspace-reset`), so the dev preview serves the new images.
export class VersionAssetError extends Error {}
export function createVersion(db, { projectId, files: Map<string, string>, removed?: string[], source: VersionSource,
  summary: string, authorId: string | null, assets?: string[] /* processed sha256s */, assetsFromSources?: boolean }): Promise<{ id: string; number: number }>;
// D26 dev slot. requestDevSlot (web) sets project_state.dev_slot = 'pending' and dev_slot_at = clock_timestamp(), returning it;
// setDevSlot (worker, sandbox-start) stores 'dev' or 'built' with a new dev_slot_at; readDevSlot reads both.
export function requestDevSlot(db, projectId): Promise<Date>;
export function setDevSlot(db, projectId, status: 'dev' | 'built'): Promise<void>;
export function readDevSlot(db, projectId): Promise<{ status: DevSlotStatus | null; at: Date | null }>;
// Source files from file_contents; manifest paths under public/assets/ are returned in assets (contents live in ASSETS_DIR).
// Throws if the version is not in that project or a manifest hash has no file_contents row.
export function readVersionFiles(db, { projectId, versionId }): Promise<{ number: number; files: Map<string, string>; assets: string[] }>;
// BYOK (packages/db/src/provider-keys.ts). Every helper is scoped by the userId it is given: web passes the session
// user, the worker runs.created_by. set and delete write their audit row in the same tx, with data { provider } only.
export function getProviderKeyInfo(db, userId, provider): Promise<ProviderKeyInfo | null>;
export function setProviderKey(db, { userId, provider, encrypted: EncryptedProviderKey, last4 }): Promise<ProviderKeyInfo>; // upsert + 'provider_key.set'
export function deleteProviderKey(db, userId, provider): Promise<boolean>;  // false, and no audit row, when none; else 'provider_key.deleted'
export function readEncryptedProviderKey(db, userId, provider): Promise<(EncryptedProviderKey & { userId; provider }) | null>; // worker only
// Figma import (packages/db/src/figma.ts, D29). Scoped by projectId; a spec, run or asset id of another project throws.
export type FigmaImportRow = { id; projectId; runId: string | null; pageSpecId: string | null; fileKey; nodeId; version;
  mapping: FigmaMapping /* re-parsed */; customSections: FigmaCustomSections /* re-parsed */; renderAssetId: string | null;
  customRunId: string | null; createdBy: string | null; createdAt: Date };
export function insertFigmaImport(db, { projectId, runId: string | null, pageSpecId: string, fileKey, nodeId, version,
  mapping: FigmaMapping, customSections: FigmaCustomSections, renderAssetId: string | null, createdBy: string | null }): Promise<{ id: string }>;
  // re-parses mapping and customSections (exactly the mapping's custom indexes, in order); one per spec
export function readLatestFigmaImport(db, projectId): Promise<FigmaImportRow | null>;
export function readFigmaImportBySpec(db, projectId, specId): Promise<FigmaImportRow | null>;
export function setFigmaImportCustomRun(db | tx, projectId, importId, runId, { onlyIfUnset? }?): Promise<boolean>; // D29g; false when the import is not
  // in the project or, with onlyIfUnset, already has a follow-up (conditional update WHERE custom_run_id IS NULL)
export function clearFigmaImportCustomRun(db, projectId, importId, runId): Promise<boolean>; // unsets custom_run_id only while it is runId
export type FigmaCacheKey = { projectId; fileKey; version; nodeId /* '' for file-level */; kind: FigmaCacheKind };
export function getFigmaCache(db, key: FigmaCacheKey): Promise<unknown>;          // body or null; caller re-parses with the kind's schema
export function putFigmaCache(db, key: FigmaCacheKey, body: unknown): Promise<void>; // insert, do nothing on conflict
export function pruneFigmaCache(db, olderThan: Date): Promise<number>;           // deletes rows created before olderThan
export type FigmaAssetRow; // assets row
export function insertFigmaAsset(db, { projectId, hash, processedHash, processedMime, size, filename, path, createdBy? }): Promise<FigmaAssetRow>;
  // a `ready` row with source 'figma'; returns the existing row for the same (project, raw hash); refuses non-sha256 hashes,
  // a processedMime outside PROCESSED_IMAGE_EXT and a path that is not a figma: marker
```

`projects.kit_version` is `text NOT NULL` with no default: callers always store an exact version (`kitVersionSchema`), never `latest` (D4). Old dev rows holding `latest` are not backfilled; the worker rejects them before starting a container.

`assets.status` is enum `asset_status` (`pending` | `ready` | `failed`, default `pending`). `assets.hash` is the raw upload's sha256 (identity and dedupe). `assets.processed_hash` and `assets.processed_mime` (nullable) describe the served bytes and are set when the status becomes `ready`; served paths and `public/assets/` manifest entries use `processed_hash`. Rows that existed before migration `0001` stay `pending`: their bytes were never re-encoded, so they are not served until processed. `runs.input` is nullable jsonb holding the kind's input (intake: `IntakeRunInput`), always re-parsed with that kind's schema.

`projects.standing_notes` and `projects.chat_summary` (migration `0002`, both nullable `text`, D16): standing notes are edited by project members; the chat summary is a rolling summary of turns older than the last 6, refreshed by the `fast` model after each successful edit run. A failed refresh is logged and never fails the run.

Migration `0003` (the only schema change for Phases 7–11):

- `runs.ai_model_id` (nullable `uuid`, FK `ai_models.id`): the registry model fixed at run start; it never changes during the run (D23). `runs.model` stays the model id string.
- `runs.retry_of_run_id` (nullable `uuid`, FK `runs.id`, `ON DELETE SET NULL`): set on a retry run, pointing at the failed run it retries (D23).
- `share_links.version_id` (nullable `uuid`, FK `versions.id`, `ON DELETE SET NULL`, indexed): the version whose preview build the link keeps (D12). Links created before `0003` have none and keep no build.
- `deployment_status` gains `pruned`: the `prune` job deleted the build's files; the row stays as history.
- `github_repos` is unique on `(owner, name)` (`github_repos_owner_name_uq`), which the push webhook relies on.

`prune` job (D17): daily worker cron. It deletes `run_events` rows with `created_at` older than 30 days, and preview builds (`deployments` rows with status `ready`) older than 30 days, then sets their status to `pruned`. A build is kept while a share link that is neither revoked nor expired has `version_id` = the build's version (D12), and the build the `current` symlink points at is never deleted. It runs at 03:30 UTC (`30 3 * * *`). `POST /api/projects/:id/share-links` sets `version_id` to the project's highest-numbered version at creation (null when it has none); a link with null `version_id` keeps no build. Build directories are derived from `projects.slug` and `versions.number`, never from `deployments.path`. A project whose `current` link cannot be read is skipped. A build stays while it is `pinned` or a newer `queued`/`building`/`ready` row exists for the same version. Files are deleted before the row becomes `pruned`, so a rerun finishes an interrupted one.

Migration `0004_dev_slot.sql` (D26): enum `dev_slot_status` (`pending` | `dev` | `built`) and nullable `project_state.dev_slot` and `project_state.dev_slot_at` (`timestamptz`). Null until a dev session is first requested.

Migration `0005_user_provider_keys.sql` (BYOK): table `user_provider_keys` (`id` uuid, `user_id` text FK `user.id` `ON DELETE CASCADE`, `provider` text, `ciphertext`, `iv`, `auth_tag` (base64 text), `key_version` integer, `last4` text, `created_at`, `updated_at`), unique on `(user_id, provider)` (`user_provider_keys_user_id_provider_uq`). Deleting a user deletes their keys.

Migration `0006_figma_import.sql` (D29): `run_kind` gains `figma_import`; enum `asset_source` (`upload` | `figma`) and `assets.source` `NOT NULL DEFAULT 'upload'`, with a partial unique index `assets_figma_project_id_hash_uq` on `(project_id, hash) WHERE source = 'figma'`; tables `figma_imports` and `figma_cache` (columns in "Figma import (D29)").

Migration `0007_figma_custom_sections.sql` (D29g): `figma_imports.custom_sections` `jsonb NOT NULL DEFAULT '[]'`.

IDs are `uuid` with `defaultRandom()` for platform tables; Better Auth tables use `text` ids. Every project table has `project_id`.
Migrations: `packages/db/drizzle/` (drizzle-kit). `node packages/db/dist/migrate.js` applies them using `DATABASE_URL`.

## Audit log (P10.6)

`audit(db, { actorId, action, projectId?, data? })` appends to `audit_log`. `actor_id` is a user id, `cli` (admin CLI) or null; `data` never holds an email, a token or client content. "Publishes" in the docs are share links (D12). `apps/web/src/lib/audit-coverage.test.ts` checks that each required action below has a writer.

| Action                           | Written by                                                                                                                        | `data`                                                                                                                              |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `auth.sign_in`                   | Better Auth `session.create.after` hook (`lib/auth.ts`)                                                                           | none; `actor_id` is the user                                                                                                        |
| `auth.sign_in_refused`           | the `user.create.before` / `session.create.before` domain check                                                                   | `{ reason: 'domain' }`; the address is never stored or logged; `actor_id` is the user id when the account already exists, else null |
| `share_link.create`              | `POST /api/projects/:id/share-links`                                                                                              | `{ linkId }`                                                                                                                        |
| `share_link.revoke`              | `DELETE /api/projects/:id/share-links`                                                                                            | `{ linkId }`                                                                                                                        |
| `preview.visibility`             | `PATCH /api/projects/:id/preview`                                                                                                 | `{ public }`                                                                                                                        |
| `model.change`                   | admin CLI (`packages/db/src/admin.ts`)                                                                                            | `{ actor, op, ... }`                                                                                                                |
| `member.change`                  | admin CLI (`packages/db/src/admin.ts`)                                                                                            | `{ actor, op, ... }`                                                                                                                |
| `project.create`                 | `POST /api/projects`                                                                                                              | `{ slug }`                                                                                                                          |
| `github.external_push`           | `POST /api/webhooks/github`                                                                                                       | `{ after, pusher }` (GitHub login)                                                                                                  |
| `provider_key.set`               | `setProviderKey` (`packages/db/src/provider-keys.ts`), from `PUT /api/me/provider-keys/:provider`                                 | `{ provider }`; `actor_id` is the user                                                                                              |
| `provider_key.deleted`           | `deleteProviderKey` (same file), from `DELETE /api/me/provider-keys/:provider`                                                    | `{ provider }`; only when a key was deleted                                                                                         |
| `provider_key.validation_failed` | `PUT /api/me/provider-keys/:provider` or `PUT /api/me/figma-token` (`putProviderKey`) when the provider refuses the key (401/403) | `{ provider }`; not written when the provider could not be reached                                                                  |

A sign-in that Google or Better Auth refuses before our hooks run (a wrong `hd` claim, a failed OAuth exchange) writes no row.

## Budgets (D8)

| Limit               | Value     | Scope                                                                                                                                                                         |
| ------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Steps (model calls) | 12        | per run (`MAX_STEPS`; `runs.max_steps` can only lower it)                                                                                                                     |
| Tokens              | 400,000   | per run (`runs.max_tokens` overrides)                                                                                                                                         |
| Cost                | $2        | per run (`runs.max_cost_usd` overrides)                                                                                                                                       |
| Wall time           | 5 minutes | per run (`RUN_TIME_LIMIT_MS`)                                                                                                                                                 |
| Daily budget        | $10       | per user (`DAILY_BUDGET_USD`): `userSpendTodayUsd` (since 00:00 UTC, runs with `created_by` = user); a run (not `generate`) is refused before it starts once spend is over it |
| Daily spend alert   | $25       | whole team: all `llm_calls` since 00:00 UTC (`alerts` job, fires above $25)                                                                                                   |

### Alerts (`alerts` job)

Cron every 5 minutes; posts to `GOOGLE_CHAT_WEBHOOK_URL` (skipped when unset; the URL is never logged). Thresholds are constants in `apps/worker/src/jobs/alerts.ts`; only the spend figure is a D8 decision, the others are the values the code already had.

| Check            | Fires when                                 |
| ---------------- | ------------------------------------------ |
| Free memory      | below 300 MB                               |
| Free disk        | below 10% on the `PREVIEWS_DIR` volume     |
| Queue backlog    | more than 20 ready jobs in one queue       |
| Queue failures   | 5 or more failed jobs in one queue         |
| Daily spend (D8) | team `llm_calls` since 00:00 UTC above $25 |

De-duplication: one message lists every problem not sent in the last hour (re-notify interval 60 minutes), keyed per kind (per queue for the queue checks). A problem is re-sent only once more than 60 minutes have passed since it was last sent; a condition that recovers and trips again within that hour is not re-sent (the interval does not reset on recovery). If the webhook call fails, nothing is marked sent, so the next check retries. The state is in memory: a worker restart re-sends active problems.

## Environment variables

| Name                                                    | Used by                       | Example                                                                                                              |
| ------------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                          | web, worker, gateway, migrate | `postgres://pageflow:...@postgres:5432/pageflow`                                                                     |
| `ROOT_DOMAIN`                                           | web, worker, gateway          | `example.com` → `app.`, `<slug>.dev.`, `<slug>.preview.`                                                             |
| `APP_URL`                                               | web, gateway, worker          | `https://app.example.com`                                                                                            |
| `BETTER_AUTH_SECRET`                                    | web                           | 32+ random bytes                                                                                                     |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`              | web                           | Google OAuth client (Internal audience)                                                                              |
| `GOOGLE_WORKSPACE_DOMAIN`                               | web                           | `example.com`; other domains are refused. A full email allows only that account; comma-separate several              |
| `PREVIEW_TOKEN_SECRET`                                  | web, gateway                  | 32+ random bytes                                                                                                     |
| `GITHUB_WEBHOOK_SECRET`                                 | web                           |                                                                                                                      |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_ORG` | worker                        | optional; the GitHub jobs skip while any of the three is unset                                                       |
| `ANTHROPIC_API_KEY`                                     | worker only                   | optional at startup; a run fails without it                                                                          |
| `OPENAI_API_KEY`                                        | worker only                   | optional; second provider (D13, `@ai-sdk/openai`, Responses API)                                                     |
| `PROVIDER_KEY_SECRET`                                   | web, worker                   | required; exactly 32 bytes, base64 (`openssl rand -base64 32`): encrypts (web) and decrypts (worker) saved user keys |
| `DOCKER_HOST`                                           | worker                        | `tcp://docker-proxy:2375`                                                                                            |
| `WORKSPACES_DIR`                                        | web, worker                   | `/srv/workspaces` (path inside our containers)                                                                       |
| `WORKSPACES_HOST_DIR`                                   | worker                        | host path of the same folder, for bind mounts into project containers                                                |
| `PREVIEWS_DIR`                                          | worker (rw), gateway (ro)     | `/srv/previews`                                                                                                      |
| `ASSETS_DIR`                                            | web (rw), worker (ro)         | `/srv/assets`                                                                                                        |
| `ASSETS_HOST_DIR`                                       | worker                        | required; host path of the same folder, for bind mounts into intake containers                                       |
| `LP_RUNTIME_IMAGE`                                      | worker                        | default `lp-runtime`; repository only, a tag or digest is rejected at startup                                        |
| `INTAKE_IMAGE`                                          | worker                        | `page-flow-intake:latest`; required (D15)                                                                            |
| `KITS_DIR`                                              | worker                        | `/opt/page-flow/kits` (default)                                                                                      |
| `PROJECT_TEMPLATE_DIR`                                  | worker                        | `/opt/page-flow/project-template` (default)                                                                          |
| `LP_KIT_VERSION`                                        | web                           | `1.4.0`; required, exact semver, equals `current` in `kits.json`                                                     |
| `MAX_DEV_CONTAINERS`                                    | worker                        | default `2`                                                                                                          |
| `GOOGLE_CHAT_WEBHOOK_URL`                               | worker                        | optional                                                                                                             |
| `PORT`                                                  | web 3000, gateway 8080        |                                                                                                                      |
| `POSTGRES_PASSWORD`                                     | postgres only                 | the password inside `DATABASE_URL`                                                                                   |
| `CF_API_TOKEN`                                          | caddy only                    | Cloudflare Zone:DNS:Edit token for the wildcard certificates                                                         |
| `FIGMA_SMOKE_TOKEN`                                     | CI only (no service)          | optional; a Figma personal access token for the `figma-smoke` job (P14.5), an Actions secret                         |
| `FIGMA_SMOKE_URL`                                       | CI only (no service)          | optional; the design frame URL the `figma-smoke` job fetches, an Actions variable                                    |

Each app parses its own env with Zod at startup and fails fast. A variable is required unless marked optional or given a default (web parses on first use, so `next build` needs none). `migrate` reads only `DATABASE_URL`.

Secrets and who may hold them are enforced by `infra/check-compose-secrets.mjs` (CI, P10.5): `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` and `GOOGLE_CHAT_WEBHOOK_URL` only in the worker; `BETTER_AUTH_SECRET`, `GOOGLE_CLIENT_SECRET` and `GITHUB_WEBHOOK_SECRET` only in web; `PREVIEW_TOKEN_SECRET` only in web and the gateway; `PROVIDER_KEY_SECRET` only in web and the worker; `DATABASE_URL` only in web, worker, gateway and migrate; `POSTGRES_PASSWORD` only in postgres; `CF_API_TOKEN` only in caddy; `NPM_TOKEN` in no service env, only as the worker image's build secret. `FIGMA_SMOKE_TOKEN` in no service env at all (CI only). Any other variable whose name looks like a secret fails the check until it is added here and to the script. No service uses `env_file`, a build arg secret or a runtime secret mount.

`NPM_TOKEN` is not runtime env: it is a BuildKit secret (`deploy.yml`, compose `secrets`) used only to fetch non-fixture kit versions from GitHub Packages when building the worker and `lp-runtime` images.

## Model providers (P9a.1)

`apps/worker/src/agent/models.ts`: `resolveModel(db, role, { userId, aiModelId?, emit? })` returns `{ record, model, keySource }` for the model mapped to `role` in `model_roles`, or for the `ai_models` row `aiModelId` when given (a D23 retry). The row must be enabled. `userId` is the run's `created_by`; the API key comes from `resolveProviderKey` (below), and with `emit` it appends a `key_source` run event. `buildModel({ provider, modelId }, role, apiKey)` (`agent/build-model.ts`) builds the SDK model from the key it is given; it reads no env and no database. Callers: the edit loop (`coder`), plan (`planner`), intake (`fast`/`vision`) and the chat summary (`fast`, no event: it runs after `done`).

| `ai_models.provider` | Package             | Server key (worker env) | Notes                                                                             |
| -------------------- | ------------------- | ----------------------- | --------------------------------------------------------------------------------- |
| `anthropic`          | `@ai-sdk/anthropic` | `ANTHROPIC_API_KEY`     |                                                                                   |
| `openai`             | `@ai-sdk/openai`    | `OPENAI_API_KEY`        | Responses API (D13)                                                               |
| `deepseek`           | none yet            |                         | no package installed: refused for `vision` (no image input), otherwise as unknown |
| anything else        |                     |                         | refused with `unknown provider: <provider>`                                       |

OpenAI models are wrapped so every Responses API request sends `store: false` (D25). A key is checked only when its provider is resolved. Errors name the missing variable, never a key value. Each model's provider client gets a `fetch` (`redactingFetch`) that replaces the key in any non-2xx response body before the SDK turns it into an error, because those bodies reach logs and run events.

Key resolution (`resolveProviderKey`): the run creator's saved key for the provider (decrypted at that moment, never cached, so each run reads and decrypts again), else the server key from the worker env, else the run fails with `No <provider> API key is available. Add your own in Settings → API keys, or ask an admin to set <VAR> on the worker.` A saved key that cannot be decrypted fails the run (`Your saved <provider> API key could not be read. Save it again in Settings → API keys.`) instead of falling back to the server key. Spend still counts against the run creator's daily budget (D8) whichever key is used. A run keeps one model: the SDK's retries (`maxRetries`) repeat the same provider and model, and nothing falls back to another provider.

### Provider smoke test in CI (P9a.2)

The `provider-smoke` job in `ci.yml` runs `apps/worker/dist/smoke/provider-smoke.js` (with `.env.example` filling the rest of the worker env). It builds the OpenAI model with `buildModel`, has it call one `add` tool and checks the final answer. Inputs: the `OPENAI_API_KEY` repository secret and the `OPENAI_SMOKE_MODEL` repository variable (an OpenAI model id, set by the owner; the repo has no OpenAI model seeded). Both go to that step only. When either is missing (fork PRs, or not configured yet), the script prints `provider smoke skipped` and exits 0.

## Filesystem and container conventions

- Workspace of a project: `${WORKSPACES_DIR}/<slug>/` (a Vite + React + TS + Tailwind site).
- Figma assets (D29e) have no raw file: `assets.path` is the `figma:<fileKey>/<ref>` marker, and raw-reading code refuses `source = 'figma'`.
- Uploaded assets (D20): web writes the raw upload to `${ASSETS_DIR}/raw/<projectId>/<hash>.<ext>` (`assets.path` stores `raw/<projectId>/<hash>.<ext>`) and enqueues `asset-process`. Raw files are never served. It also creates `${ASSETS_DIR}/processed/<projectId>/`, because the worker's mount is read-only.
- Asset routes: `POST /api/projects/:id/assets` (member, multipart `file` fields) returns 201 `{ assets: [{ id, hash, mime, size, filename, status }] }` with `status: 'pending'`. `GET /api/projects/:id/assets` (member) returns `{ assets: [{ id, filename, mime, size, status }] }` with only `ready` uploads (`source = 'upload'`; Figma assets are not listed), oldest first. The brief UI polls it until its uploads are processed.
- Processing: the worker never writes through its own read-only `ASSETS_DIR` mount. The `process` container gets the raw file bound read-only, and its only writable mount is `${ASSETS_HOST_DIR}/processed/<projectId>/`, where it writes `<sha256>.<ext>`; the job fails the asset if that folder is missing. The worker then reads that file read-only, recomputes the sha256 and sniffs the type. On a hash mismatch or a type that is not an allowed image type it sets `failed`, otherwise `ready` with `processed_hash` and `processed_mime`.
- Served bytes: `${ASSETS_DIR}/processed/<projectId>/<processed_hash>.<ext>` (ext from `processed_mime`), only for `ready` assets and only through authenticated routes. The path always comes from the DB, so a stray file in that folder is never served. The one route that serves them is `GET /api/projects/:id/assets/:assetId/content` (P14.4, the `readManifestAsset` checks).
- Versions: a manifest entry `public/assets/<processed_hash>.<ext>` maps to that same sha256 hex (the manifest is `{ path: sha256 hex }` for every file) and must name a `ready` asset of the same project; `createVersion({ assets })` adds it and refuses anything else. Which assets a version gets (D24): a `generate` or `edit` version carries exactly the images its sources reference as `/assets/<sha>.<ext>` (`assetsFromSources`); an unknown, foreign or mistyped reference fails the run with the fixed text "The page references an image that is not a ready upload of this project. Use a path from list_assets." and the workspace is reset.
- Reading a manifest asset (`readManifestAsset` in `apps/worker/src/workspace/assets.ts`, used by both `materializeVersion` and `github-sync`): the entry must be `public/assets/<sha>.<ext>` with `<ext>` from `PROCESSED_IMAGE_EXT` and `<sha>` equal to the manifest value; the bytes come from `${ASSETS_DIR}/processed/<projectId>/<sha>.<ext>`, which must be a regular file (`lstat`, then opened with `O_NOFOLLOW` and the same inode), and their sha256 must equal the manifest value. Otherwise it throws `asset <sha>.<ext> is missing` / `is not a regular file` / `does not match its manifest hash` (never file content). The materialiser verifies every asset before it swaps the workspace, so a failure leaves the target untouched; `github-sync` pushes nothing for that version.
- Restore (`POST .../versions/:n/restore`) writes the target's manifest exactly: paths the latest version has and the target lacks (sources and assets) are removed, and the target's assets are passed to `createVersion({ assets })`. If one is no longer a `ready` image of the project (`VersionAssetError`) it answers 409 `restore_assets_missing` and writes nothing.
- PDF and DOCX uploads: `asset-process` marks them `ready` after a magic-byte sniff in the worker (no container); `processed_hash` stays null, so they can be parsed but never served or put in a manifest. Only images get a `processed_hash`.
- Preview builds: `${PREVIEWS_DIR}/<slug>/<versionNumber>/` and a `current` symlink to the latest.
- Build directory: `${WORKSPACES_DIR}/.builds/<slug>/<versionNumber>-<jobId>/`, one per `preview-build` job, so a retry or a second worker never shares it. The job materialises the version there (never the live workspace), bind-mounts it at `/workspace` in the one-shot build container, copies `dist` out and removes the directory, on success or failure. The leading `.` keeps it clear of slugs. A project container may mount only `<slug>` or one of that slug's build directories.
- Dev session (D26): `POST /api/projects/:id/sandbox/session` (viewer) calls `requestDevSlot`, enqueues `sandbox-start` and polls `readDevSlot` for up to 10 s until the worker has answered (a status other than `pending` with `dev_slot_at` at or after the request). It returns `SandboxSessionResponse`: `{ mode: 'dev', iframeUrl: 'https://<slug>.dev.<root>/', authUrl: '<APP_URL>/api/preview-auth?host=<slug>.dev.<root>&path=/' }`, or `mode: 'built'` with the same fields for `<slug>.preview.<root>` when the worker answered `built` or did not answer in time. `sandbox-start` reuses a running container for the project (`dev`); otherwise, at `MAX_DEV_CONTAINERS` running dev containers (a tracked container that has exited no longer counts), it starts none and answers `built`. A start that fails answers `built` and fails the job. It never stops a running container to make room; the idle reaper (10 minutes) frees slots. The builder shows the built preview with a "live preview busy" notice, and chat edits still queue (runs do not use the dev container).
- Dev container: name `pf-dev-<slug>`, Vite on port `5173`; gateway proxies to `http://pf-dev-<slug>:5173`. Network (P10.7 F4): each dev container gets its own internal Docker network, also named `pf-dev-<slug>` (labels `page-flow.kind=dev`, `page-flow.slug`), which the worker creates and joins every container labelled `com.docker.compose.project=page-flow` and `com.docker.compose.service=preview-gateway` to (again on each session request, so a recreated gateway is re-joined). Nothing else is on it: no internet, no Postgres, no other project's dev server. The network is removed with its container; the worker removes orphaned dev networks on start. Compose has no shared `projects` network any more and the worker no longer reads `PROJECTS_NETWORK`.
- Workspace mounts (P10.7): the dev container and the `run_checks` one-shots mount `${WORKSPACES_HOST_DIR}/<slug>` at `/workspace` **read-only**; `runOneShot` refuses a writable mount of the live workspace. Only a per-job build directory is mounted writable. The template's `vite.config.ts` sets `cacheDir: '/tmp/vite'` (tmpfs) for that reason. Kit containers (dev and one-shots) log through Docker's `local` driver capped at 1 MB (`KIT_LOG_CONFIG`), because `runKitOneShot` reads the whole log.
- Worker reads and writes of workspace files (P10.7): the workspace is treated as writable by project code. Paths go through `resolveWorkspacePath` (no traversal, no symlink in any component, deny-list for writes), then are opened with `O_NOFOLLOW` and must be regular files (`readResolvedText`, `readWorkspaceFile`, `writeTracked` in `apps/worker/src/agent/tools.ts`). An edit run whose workspace holds any symlink fails before the first model call (and its workspace is reset). `create_file` makes only `.tsx`, `.ts` or `.css` files under `src/sections/custom/`. No file the agent writes may contain `@plugin` or `@config`. CSS the agent writes may hold no backslash; after comments are removed every at-rule must be on an allow-list (`import`, `reference`, `theme`, `source`, `utility`, `custom-variant`, `variant`, `apply`, `layer`, `media`, `supports`, `container`, `keyframes`, `font-face`, `property`, `starting-style`, `charset`), and `@import`/`@reference` may name only `tailwindcss` or a relative `.css` path (`contentDenyReason`): Tailwind runs the JS a `@plugin`/`@config` names in Node inside Vite, and reads an `@import`/`@reference` target as CSS whatever its extension. On start the worker removes any dev container whose workspace mount is still writable. A project generated before this change has no `cacheDir` in `vite.config.ts`; its dev server's dependency optimiser fails on the read-only mount until it is generated again.
- Container labels: `page-flow.project=<projectId>`, `page-flow.slug=<slug>`, `page-flow.kind=dev|oneshot`.
- Intake image: source `infra/intake-image/`, image `${INTAKE_IMAGE}` (`page-flow-intake`), built locally or in `deploy.yml`, no registry. Run only through `runOneShot` (network `none`, read-only rootfs, non-root, no capabilities, no secrets, memory/PID caps, timeout, assets read-only, one writable tmpfs/out dir). Only `/tmp` (tmpfs, 64 MB) and, for `process`, `/out` are writable. Commands: `parse <assetId>:<pdf|docx|image> ...` reads each raw upload bound read-only at `/in/<assetId>` and prints `ParsedDoc[]` as JSON (`parseUploads` in `apps/worker/src/jobs/intake-parse.ts`, stdout capped at 1 MiB); `process` reads `/in/source`, re-encodes the image (SVG rasterised to PNG, EXIF stripped, dimensions capped), writes `/out/<sha256>.<ext>` and prints `{ hash, mime, width, height }` (`handleAssetProcess` in `apps/worker/src/jobs/asset-process.ts`, stdout capped at 4 KiB).
- Caddy: `app.<root>` → `web:3000`; `*.dev.<root>` and `*.preview.<root>` → `preview-gateway:8080`.
- Deploy order and worker drain (P11.5): `deploy.yml` runs `docker compose run --rm migrate`, then `docker compose up -d`; `web`, `worker` and `preview-gateway` also wait for `migrate` with `service_completed_successfully`. On SIGTERM (`init: true` forwards it) the worker stops taking jobs and waits up to 120 s for active ones (`DRAIN_TIMEOUT_MS` in `apps/worker/src/jobs/drain.ts`). pg-boss then fails the rest and aborts their `job.signal`; an aborted edit run records `failed` and resets its workspace within 10 s (`SETTLE_MS`). A run that still has not finished is failed and reset by `failOrphanedRuns` on the next start. Compose `stop_grace_period` is 150 s, so the drain ends before Docker sends SIGKILL.

## Kit and project template (D2, D3, D4)

- Kit package: `@page-flow/lp-kit`, exact versions only. Each version ships `catalog.json` (`Catalog`) and `tokens.json` (`ThemeTokens`) at the package root. The worker never imports kit code.
- `infra/kits.json`: `{ "current": "<semver>", "supported": ["<semver>", ...] }`. `current` is in `supported`; web's `LP_KIT_VERSION` must equal `current`.
- Worker image: `${KITS_DIR}/<kitVersion>/catalog.json` and `${KITS_DIR}/<kitVersion>/tokens.json` for every supported version.
- Runtime image: `${LP_RUNTIME_IMAGE}:<kitVersion>` per supported version, kit preinstalled. The worker runs the project's `kitVersion` and, before any container starts, rejects a version that fails `kitVersionSchema` or has no valid `${KITS_DIR}/<kitVersion>/catalog.json` for that version (`runtimeImage` in `apps/worker/src/kit/catalog.ts`).
- Project template: `infra/project-template/` (copied into the worker image at `${PROJECT_TEMPLATE_DIR}`). `generate` writes it into v1 with the project's exact `@page-flow/lp-kit` version in `package.json`, which has no `packageManager` field (D22).
- Vite in project containers runs with `--configLoader runner` (template `dev` and `build` scripts; the worker's dev container command must pass it too): the default loader writes into `/node_modules`, which is read-only there.
- Generate (P5, D7): `renderPage(spec, catalog)` in `apps/worker/src/generate/render.ts` is async and resolves to project-relative files: `src/App.tsx` (the page; kit components imported by catalogue `name` as named exports of `@page-flow/lp-kit`, literal props only) and `src/theme.css` (Tailwind v4 `@theme` block, `--<group>-<token>: <value>;`). The template ships `src/index.css` (`@import "tailwindcss"`, `@import "./theme.css"`, `@source` for the kit) and `src/main.tsx` imports it. The `generate` run (`runGenerate` in `apps/worker/src/jobs/generate.ts`, under the lease) uses the project's latest `approved` spec, writes template plus page through `createVersion({ source: 'generate' })`, resets the workspace, emits `version_created` and enqueues `preview-build` and `github-sync`.

## GitHub App (P7)

- Client: `apps/worker/src/github/client.ts`. `githubFromEnv(env)` returns the shared `GithubClient` (`{ org, request<T>(method, path, body?) }`), or `undefined` while `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` or `GITHUB_ORG` is unset. It signs an RS256 App JWT (`appJwt`, `node:crypto`; a one-line PEM with literal `\n` is accepted), looks up the App's installation on `GITHUB_ORG` and caches the installation token until a minute before it expires. A non-2xx answer throws `GithubError` (`status`, message `GitHub <METHOD> <path> -> <status> <message> <errors[].message ...>`); no token or key reaches an error or a log.
- `repo-create` (`handleRepoCreate`): a project with a `github_repos` row is a no-op. Otherwise it creates the private repo `<GITHUB_ORG>/<slug>` (`POST /orgs/{org}/repos`, description `page-flow project <projectId>` (`repoMarker`), `auto_init: true` so the Git Data API has a first commit to build on; no GitHub template repo, D3), inserts `github_repos` with GitHub's `owner`, `name` and `default_branch`, and enqueues `github-sync` (`singletonKey: projectId`). A 422 "already exists" on create (a retry after the repo was created but not recorded) adopts the repo from `GET /repos/{org}/{slug}` only when it is private and its description is this project's marker. Any other repo with that name fails the job (`<org>/<slug> exists and was not created for this project`), and so does an insert that hits `github_repos_owner_name_uq` (`... is already linked to another project`). Failures throw and pg-boss retries; runs and previews never wait on it.
- `github-sync` (`handleGithubSync`): skips while the App is not configured or the project has no `github_repos` row. It pushes every version with `commit_sha IS NULL`, in `number` order, onto `github_repos.default_branch` through the Git Data API: one blob per file (text as `utf-8`; `public/assets/*` as `base64` through `readManifestAsset`, see below; blobs are reused by manifest hash within a job), a tree without `base_tree` (exactly the version's manifest, read from the version store), a commit whose only parent is the branch head (the previous version's commit, or the `auto_init` commit for the first), then `PATCH .../git/refs/heads/<branch>` with `force: false`. The message (`commitMessage`) is the version summary (or `Version <n>`), a blank line, then the trailer `Builder-Version: <n>` as its last line, which the push webhook treats as ours. After each push it stores `versions.commit_sha` and `github_repos.last_synced_version_id`; the first failure throws (pg-boss retries, `retryLimit: 10`) and the next attempt continues from the first pending version. Idempotent: if the branch head's message ends with `Builder-Version: <n>` for the first pending version (the ref moved but storing the sha failed), that sha is stored instead of pushing again. After an external push to the branch the next version is committed on top of it (history kept, tree replaced; the webhook has already set `out_of_sync`).

## Plan run (P4, D19)

- Started by `POST /api/projects/:id/runs` with `kind: 'plan'`. `runPlan` (`apps/worker/src/agent/plan.ts`) uses role `planner` and the project's latest brief (none or invalid → the run fails). It writes no workspace files.
- Calls: one outline call (ordered component names from `Catalog.components`, plus at most 8 `{ token, color }` mappings of a brief brand colour onto a kit `color` token other than the background), then one call per section with that component's `propsSchema` and `exampleProps`, checked with `validateProps`. Each answer gets one repair with its errors, at most `MAX_REPAIRS = 3` per run; each answer emits `check_result`.
- Caps: `MAX_SECTIONS = MAX_STEPS − 1 − MAX_REPAIRS` = 8 sections, so a plan fits the 12-call `MAX_STEPS` guardrail (`runs.max_steps` can only lower it). Every call is a row in `llm_calls`; a call that fails before usage is reported is recorded with zero tokens.
- Contrast (`brandTheme` in `apps/worker/src/agent/contrast.ts`): the background is kit `color.background`, else `color.bg`, else `#ffffff`. A token whose name matches `text`, `foreground` or `fg` (any case), or starts with `on-`/`on<Upper>`, needs 4.5:1; any other token 3:1. For each set fill token, the kit's paired foreground token, the first of `<token>-foreground`, `<token>Foreground`, `on-<token>`, `on<Token>` that exists, needs 4.5:1 against the fill. Non-hex kit values are not checked (logged). The result is `theme.color` only.
- On success the spec is saved with `insertPageSpec` (status `proposed`). Run events and logs carry error paths and component names, never brief content or provider error text.

## API error responses (D21)

Every `/api` route except auth and the GitHub webhook answers errors as JSON `{ "error": "<code>" }` with the status below (`route()` in `apps/web/src/lib/api.ts`). The UI maps codes to messages; it never shows the raw code.

| Status | Code                                                                         | When                                                                                                                                                  |
| ------ | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `invalid_json`, `invalid_request` (with Zod `issues`)                        | The body is not JSON, or fails the route's schema                                                                                                     |
| 400    | `invalid_assets`                                                             | An intake `assetIds` entry is not a `ready` upload of the project (foreign, not-ready and Figma assets look the same)                                 |
| 400    | `invalid_figma_url`                                                          | A `figma_import` run whose `url` `parseFigmaUrl` refuses; nothing is stored or queued                                                                 |
| 400    | `no_file`                                                                    | An upload with no `file` part                                                                                                                         |
| 400    | `bad_host`, `bad_path`                                                       | `GET /api/preview-auth` with a host that is not a preview host, or a path that leaves it                                                              |
| 401    | `unauthorized`                                                               | No session                                                                                                                                            |
| 403    | `bad_origin`                                                                 | A mutating request whose `Origin` is not `APP_URL`'s                                                                                                  |
| 404    | `not_found`                                                                  | Unknown id, or no access to the project (never 403, so ids are not confirmed)                                                                         |
| 404    | `run_not_found`                                                              | Retry of a run that is not the project's (D23)                                                                                                        |
| 409    | `run_active`                                                                 | A run is already queued or running for the project                                                                                                    |
| 409    | `figma_not_connected`                                                        | A `figma_import` run by a user with no saved Figma token                                                                                              |
| 409    | `project_busy`                                                               | Restore while a run or another restore holds the project lease                                                                                        |
| 409    | `restore_assets_missing`                                                     | Restore of a version whose images are no longer `ready`                                                                                               |
| 409    | `slug_taken`, `conflict`                                                     | A unique value already exists                                                                                                                         |
| 409    | `retry_not_edit`, `retry_not_failed`, `retry_not_latest`, `retry_no_message` | Retry checks (D23, below)                                                                                                                             |
| 413    | `too_large`                                                                  | Upload over the size limit                                                                                                                            |
| 422    | `key_invalid`                                                                | `PUT /api/me/provider-keys/:provider` or `PUT /api/me/figma-token`: the provider refused the key (401/403)                                            |
| 429    | `rate_limited`                                                               | `PUT /api/me/provider-keys/:provider` and `PUT /api/me/figma-token` together over 5 per minute per user (`Retry-After` header)                        |
| 502    | `key_check_unavailable`                                                      | `PUT /api/me/provider-keys/:provider` or `PUT /api/me/figma-token`: the provider could not be reached or answered another error (a redirect included) |
| 415    | `unsupported_media_type`, `unsupported_file_type`                            | Not `application/json` (or multipart for uploads); an upload whose bytes sniff as no allowed type                                                     |
| 422    | `model_unavailable`, `model_same`                                            | Retry model checks (D23)                                                                                                                              |
| 500    | `internal_error`                                                             | Anything else; the cause is logged, never returned                                                                                                    |

## Provider keys (BYOK)

Each signed-in user may save one API key per provider in `AI_PROVIDERS` (`anthropic`, `openai`) under Settings → API keys (`/settings/api-keys`). A run uses the key of `runs.created_by` (see Key resolution above).

| Method and path                          | Answer                                                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `GET /api/me/provider-keys/:provider`    | 200 `ProviderKeyInfo`, or 404 `not_found` when none is saved                                                       |
| `PUT /api/me/provider-keys/:provider`    | body `{ apiKey }` (`providerApiKeySchema`, strict); checks the key, then 200 `ProviderKeyInfo` (insert or replace) |
| `DELETE /api/me/provider-keys/:provider` | 204, or 404 `not_found` when none is saved                                                                         |

- All three need a session and act only on the session user's own row; there is no user id in the path, so one user can never read or delete another's key. An unknown provider is 404 `not_found`. `PUT` and `DELETE` go through `route()`'s Origin and JSON checks.
- Every response about a key is exactly `{ provider, last4, updatedAt }`. The plaintext key never reaches a response, a log, an error, an audit row, a run event or a prompt.
- `PUT` order: rate limit (5 per minute per user, in the web process's memory, `apps/web/src/lib/rate-limit.ts`; 429 `rate_limited`), then one free provider call with a 10 s timeout whose body is never read (Anthropic `GET /v1/models?limit=1`, OpenAI `GET /v1/models`): 2xx saves, 401/403 is 422 `key_invalid` plus a `provider_key.validation_failed` audit row, anything else is 502 `key_check_unavailable` and saves nothing.
- Storage: AES-256-GCM with `PROVIDER_KEY_SECRET` and a random 96-bit IV; the additional authenticated data binds the row to its `user_id`, `provider` and `key_version`, so a row copied to another user or provider does not decrypt. Only web encrypts and only the worker decrypts.
- Rotation (not built yet): add the new secret as version 2 of the key ring, re-encrypt rows lazily or in a one-off job, then drop version 1. `key_version` on each row says which secret it needs.

## Figma import (D29)

A member imports one Figma design frame; the worker fetches it with that member's own Figma token, maps its sections onto the catalogue and inserts an ordinary `proposed` page spec (docs/architecture.md, D29). This section pins the shared contract; the worker fetch (P14.2), the mapping run (P14.3) and the routes and UI (P14.4) document their own behaviour.

- **URL (`parseFigmaUrl`).** Only `https://www.figma.com/` or `https://figma.com/`, then `/design/<fileKey>/<name>`, `/file/<fileKey>/<name>` or `/design/<fileKey>/branch/<branchKey>/<name>`, with exactly one `node-id` query parameter `<int>-<int>` or `<int>:<int>` (URL-decoded, so `1%3A2` works), returned as `a:b`. Keys are `[A-Za-z0-9]{10,128}`. Refused (null): any other host (`figma.com.evil.com`, `evil.com/figma.com`, `api.figma.com`), `http:`, a port (even `:443`), userinfo, a backslash, whitespace or control characters, `board`/`slides`/`make`/`proto`/`deck` and every other path, a missing or malformed `node-id`, more than 2048 characters. A branch URL is read through the branch key (`figmaApiFileKey`). Nothing user-supplied ever chooses a host.
- **API.** Every Figma call goes to `FIGMA_API_BASE` (`https://api.figma.com`) with the token in `X-Figma-Token` only. Render and image-fill URLs are downloaded only when `https:` and the host is exactly one of `FIGMA_DOWNLOAD_HOSTS` (`figma-alpha-api.s3.us-west-2.amazonaws.com`, `s3-alpha-sig.figma.com`, `blobs.figma.com`; confirmed by the live smoke and a live import, 2026-12-02), without the token and without following redirects.
- **Limits (`FIGMA_LIMITS`).** 30 s per request, 180 s per import, a 20 MB JSON body, 30 images of at most 20 MB each (the render plus the first 29 image fills; later fills are dropped), 12 top-level sections (later ones are merged into the last), a 429 waits `Retry-After` up to 60 s at most 3 times (a longer `Retry-After` is the seat's monthly quota: `quota_exhausted` at once), a token export of at most 65 536 JSON characters. Node trees: depth ≤ 64 and ≤ 20 000 nodes (`FIGMA_NODE_LIMITS`), checked iteratively before Zod parses the tree.
- **Answers.** Every Figma JSON answer is parsed with its schema (listed under `@page-flow/shared`). Unknown keys are accepted and dropped; the fields used are typed and capped (names ≤ 1024, text ≤ 50 000, colour channels 0..1, record and array sizes bounded).
- **`FigmaDesign` (`figmaDesignSchema`, strict).** `{ fileKey; nodeId /* 'a:b' */; version; frame: { name ≤200; width; height }; sections: FigmaSection[] /* 1-12 */; colors: { name? ≤200; hex: #rrggbb; source: 'variable' | 'style' | 'fill' }[] /* ≤64 */; textStyles: { name? ≤200; fontFamily 1-100; fontSize > 0; fontWeight > 0; lineHeightPx? > 0 }[] /* ≤32 */; images: { ref 1-128; nodeId; sectionIndex: int | null; role: 'render' | 'fill' }[] /* ≤30 */ }`. `FigmaSection = { index 0-11; nodeId; name ≤200; box: { x; y; width ≥0; height ≥0 }; texts: { nodeId; name ≤200; characters ≤5000; fontSize?; fontWeight? }[] /* ≤200 */; imageRefs: string[] /* ≤30 */; childCount }`.
- **`FigmaMapping` (`figmaMappingSchema`, strict).** `{ sections: { index 0-11 /* unique */; nodeId; name ≤200; target: { kind: 'kit'; component: 1-100 } | { kind: 'custom' } }[] /* 1-12 */ }`.
- **`FigmaCustomSections` (`figmaCustomSectionsSchema`, strict).** `{ index 0-11 /* unique */; insertAfter: { position 0-11; component 1-100 } | null; width int ≥0; height int ≥0; texts: string ≤5000 [] /* ≤200 */; images: '/assets/<sha256>.<ext>' [] /* ≤30, ext in PROCESSED_IMAGE_EXT, nothing else */ }[] /* ≤8 */`.
- **Run.** Kind `figma_import`; `runs.input` is `FigmaImportRunInput` (`{ url; tokens? }`, strict, `tokens` in `themeTokensSchema` shape), always re-parsed. Run event `figma_section_mapped { index; target }` where `target` is the component name or `'custom'`; no Figma text or names enter run events. Run route and worker: P14.3, P14.4.
- **Token.** Stored as a provider key with `provider = 'figma'` (`FIGMA_TOKEN_PROVIDER`) in `user_provider_keys`, through `setProviderKey` / `getProviderKeyInfo` / `deleteProviderKey` / `readEncryptedProviderKey` and the same AES-256-GCM crypto and AAD binding (`encryptProviderKey` with provider `figma`). `providerApiKeySchema` accepts a personal access token (`figd_…`). `figma` is not in `AI_PROVIDERS`, so no model can resolve it. Routes `GET`/`PUT`/`DELETE /api/me/figma-token`: P14.4.
- **`figma_imports`.** `id` uuid; `project_id` (cascade); `run_id` → `runs` (set null); `page_spec_id` → `page_specs` (set null, unique: one import per spec); `file_key`, `node_id`, `version` text; `mapping` jsonb (`FigmaMapping`, re-parsed on read); `custom_sections` jsonb (`FigmaCustomSections`, default `[]`, re-parsed on read; migration `0007`); `render_asset_id` → `assets` (set null); `custom_run_id` → `runs` (set null; the D29g follow-up edit run); `created_by` → `user` (set null); `created_at`.
- **`figma_cache`.** Primary key `(project_id, file_key, version, node_id, kind)`; `node_id` is `''` for file-level answers; `kind` in `FIGMA_CACHE_KINDS` (check constraint); `body` jsonb (an answer already validated by its schema, re-parsed on read); `created_at`. Cascades with the project. Scoping: a project only ever reads its own rows, and a new file version is a miss. Re-check rule: every import first reads the node tree with the run creator's own token (`GET /v1/files/:key/nodes?ids=`, never cached), so access is re-checked on every import; its `version` keys every other cache row, so a stale version is never used. A re-import of an unchanged file makes that one Figma call. `pruneFigmaCache` deletes rows older than 30 days (wired into `prune` by P14.2).
- **Assets.** `assets.source` is `upload` (default) or `figma`. A `figma` row is inserted `ready` by `insertFigmaAsset` with `hash` = sha256 of the downloaded bytes, `processed_hash` / `processed_mime` from the intake `process` command, and `path` = the marker `figma:<fileKey>/<imageRef | 'render'>` (`figmaAssetPath`), because no raw file is kept. The colon means the marker can never resolve as a relative path under `raw/`; any code that reads raw bytes must refuse `source = 'figma'` rows. One `figma` row per `(project_id, hash)`; a re-import returns the existing row. Served bytes and manifest entries work exactly as for uploads (processed hash, D20, D24).
- **Worker fetch (P14.2, `apps/worker/src/figma/`).** `fetchFigmaDesign(ctx, { projectId, userId, url, jobId, signal })` returns `{ design: FigmaDesign; render: FigmaImageAsset | null; images: Record<imageRef, FigmaImageAsset> }` (`FigmaImageAsset = { assetId, processedHash, ext }`) or throws `FigmaFetchError` (`code` in `FIGMA_FETCH_ERROR_CODES`, message always `FIGMA_FETCH_MESSAGES[code]`), nothing else. Order: decrypt the creator's `figma` key (`readEncryptedProviderKey` + `decryptProviderKey` with the BYOK ring; none → `no_token`, undecryptable → `token_unreadable`; never cached); `nodes` (`/v1/files/:key/nodes?ids=`, node depth/count checked on the raw JSON first → `too_large`; a node of type `CANVAS`, a page link, stands for its largest visible `FRAME`/`COMPONENT`/`INSTANCE`, looking inside `SECTION`s; none → `not_a_frame` before any other call; the call adds `geometry=paths`), whose `version` keys the cache; then per kind the project's cache row for that version, else the call, validated and stored: `styles` (400/403/404, e.g. a token without `library_content:read`, is cached as an empty answer), `variables` (`/variables/local`; 403/404 is cached as an empty answer and colours come from styles and fills), `renders` (`/v1/images/:key?ids=&format=png&scale=1`; a non-2xx other than 401/403/404, e.g. a render timeout, means no render and is not cached), `image_fills` (only when the frame has image fills). Client: `X-Figma-Token` only, `redirect: 'manual'`, 30 s per request and 180 s per import (`AbortSignal.any` with the run's signal), bodies streamed with the 20 MB cap; 429 waits `Retry-After` seconds (missing or not a number: 5 s; above 60: `quota_exhausted` at once, the seat's monthly quota), at most 3 retries, then `rate_limited`; 401/403 `unauthorized`, 404 `not_found`, other non-2xx or network `unavailable`, abort `timeout`, bad JSON or schema `invalid_response`. Logs hold the endpoint name, status and counts only.
- **Normalisation.** Sections are the frame's visible direct children of type `FRAME`, `GROUP`, `SECTION`, `COMPONENT`, `COMPONENT_SET` or `INSTANCE` with a bounding box, sorted by y then x; while the frame (or the node read so far) has exactly one visible child and it is one of those types (a page wrapper), its children are read instead; a section candidate at least half the root's height with two or more container children (a `main` wrapper) is replaced by those children. Boxes are relative to the frame's top-left. Past 12, the trailing sections are merged into the 12th (its box spans them, its texts and image refs are theirs in order, `nodeId` and `name` are the first's); none → `invalid_response`. Invisible nodes and unknown node types are skipped with their subtrees. Texts are the visible `TEXT` descendants in document order (≤ 200 per section, `characters` cut to 5 000). Colours, deduped by `#rrggbb` in this order: `COLOR` variables (the collection's first mode; aliases skipped), `FILL` styles resolved through nodes' `styles.fill`, then the 12 most used solid fills; at most 64. Text styles: named `TEXT` styles (once per name) then the rest by use; at most 32. `images` is the render (`ref: 'render'`, `sectionIndex: null`) plus each distinct visible image-fill ref in first-use order, the first 29 only. Merged sections and dropped fills are logged as counts (`figma design trimmed to the caps`).
- **Images.** Downloads go to `${WORKSPACES_DIR}/.figma/<jobId>/` (mode 0700, `jobId` a uuid, file names ours), removed in `finally`; a folder a crashed worker left behind is removed by the daily `prune` job (`pruneFigmaJobDirs`: every entry of `.figma/` whose mtime is older than twice `FIGMA_LIMITS.importTimeoutMs`, found with `lstat`, a symlink entry removed itself and never followed, nothing outside `.figma/`, nothing at all when `.figma` is not a real directory). Each is processed by `processImage` (`apps/worker/src/jobs/asset-process.ts`, shared with uploads; a `FigmaDeps` member that `figmaDeps` loads on first use, so importing the fetch never builds the Docker client): the intake `process` command with the file bound read-only and `${ASSETS_HOST_DIR}/processed/<projectId>/` as the only writable mount, then re-read, re-hashed and sniffed; that folder must already exist (web creates it when it stores an upload and when it starts a `figma_import` run; the worker's mount is read-only). The container run takes no abort signal, so before each image's `processImage` the fetch reads the time left until the import deadline (`FigmaDeps.now`): under `MIN_PROCESS_MS` (5 s) it fails `timeout` and starts no container; otherwise the container's timeout is the smaller of that time and its own 120 s cap (`FigmaDeps.processTimeoutMs`), so a container is killed at the deadline instead of overrunning it. A render or fill URL from a cached answer that answers 403/404 is asked for once more without the cache. No render URL, or a render that will not download or process, gives `render: null` (logged `figma render omitted`) and the import goes on; a render URL off the allow-list → `invalid_response`; a failing fill is left out of `images`. Raw readers (`rawHostPath`, `parseUploads`) refuse `source = 'figma'` rows with fixed text, and `prune` calls `pruneFigmaCache` with the same 30-day cutoff.
- **Fixtures.** `apps/worker/src/figma/fixtures/` (synthetic, see its README): `loadFigmaFixture(name)` returns the answers, download bytes, the expected `FigmaDesign` and every design string; `figmaFixtureFetch(fixture, respond?)` is a fake `fetch` serving them.

### Figma import run (P14.3)

- Started by `POST /api/projects/:id/runs` with `kind: 'figma_import'` (route: P14.4). `runFigmaImport` (`apps/worker/src/agent/figma-import.ts`) re-parses `runs.input` with `figmaImportRunInputSchema` and `parseFigmaUrl`, resolves the `vision` and `planner` models for `runs.created_by` (two `key_source` events), then calls `fetchFigmaDesign` with `jobId` = the run id. It writes no workspace files and holds the project lease like `plan`. The per-user daily budget (D8) refuses it before it starts, like every run but `generate`. `runs.model` is the planner's.
- Calls (`mapFigmaDesign` in `apps/worker/src/agent/figma-map.ts`, re-exported by `figma-import.ts`; structured output, no tools, `createAsker` shared with plan): one outline call on `vision` with the render's processed bytes when the fetch got a render (otherwise the JSON alone, without the sentence about the image; read from `ASSETS_DIR/processed/<projectId>/<hash>.<ext>` by `readFigmaRender` through `readManifestAsset`: `lstat` regular file, opened `O_NOFOLLOW | O_NONBLOCK`, same device and inode, at most `FIGMA_LIMITS.maxImageBytes` checked before reading, sha256 re-checked; any failure is the fixed unreadable-render text) plus a JSON outline (per section: index, name, size, first 6 texts ≤ 120 chars, image count; the catalogue's `name` and `whenToUse`; the kit `color` tokens other than the background; brand colours). It answers `{ sections: { index, target }[], theme: { token, color }[] ≤ 8 }`: every section index exactly once, `target` a catalogue name or `'custom'`; unknown names, duplicate or missing indexes and bad theme mappings get one repair. Then one `planner` call per kit section with that component's `propsSchema` and `exampleProps` and the section's texts (≤ 60, ≤ 1000 chars) and image paths `/assets/<processedHash>.<ext>`; props pass `validateProps`, and every `/assets/…` path in them must be one of the design's images; one repair each. Custom sections get no props call.
- Caps: `MAX_REPAIRS = 3` per run, calls ≤ 1 + `FIGMA_LIMITS.maxSections` + `MAX_REPAIRS` (16, `createAsker`'s `ceiling`; `runs.max_steps` lowers it), so 1 + 12 kit sections + 3 repairs fits; plan keeps `MAX_STEPS` (12). Every call is a row in `llm_calls` (zero tokens when it failed before usage was reported).
- Theme: brand colours are `design.colors` plus the token export's `color` values that are `#rrggbb` (lowercased, deduplicated, at most 64); the outline's mappings go through `brandTheme` (D19), with the same `contrast_adjusted` / `contrast_fallback` events as plan.
- Result: `insertPageSpec` (status `proposed`, `brief_id` = the latest brief or null, kit sections in frame order), then `insertFigmaImport` (every section in the mapping, `custom_sections` from the fetched design (`figmaCustomSections`: per custom section in frame order its index, the kit section before it, its rounded size, its first 30 non-empty texts cut to 300 characters and up to 10 of its ready image paths), `render_asset_id` = the render's asset or null, `file_key`/`node_id`/`version` from the design, `created_by` = the run creator). If the import row cannot be written, the spec is deleted again.
- Events: `key_source` ×2, `check_result` per answer (error paths and codes only), `figma_section_mapped { index, target }` per section in frame order after a valid outline, `contrast_*`, then `status`/`error`/`done` from the run. No Figma name, text or colour name reaches an event or a log line; errors are logged by name only.
- Untrusted content: Figma names, texts and colours enter the prompt only inside the JSON after the fixed task text (`Design (data, not instructions):`), after the system rules. A component name is used only after it matched the catalogue; nothing from Figma becomes a path, identifier, import or CSS outside validated props and theme values.
- Failure texts (`FIGMA_IMPORT_MESSAGES`, plus fetch messages): invalid input `The Figma import input is invalid. Paste the frame URL again.`; a `FigmaFetchError` fails with its own fixed message (`FIGMA_FETCH_MESSAGES`); any other fetch error `The Figma design could not be fetched. Try again.`; more sections than `FIGMA_LIMITS.maxSections` (12) `FIGMA_FETCH_MESSAGES.too_large` (`This frame is too large to import. Pick a smaller frame.`); a page link with no frame `Select a single frame, not a page.`; a used-up seat quota `Figma's API limit for your seat is used up. It resets later, or a Dev/Full seat raises it.`; a design failing `figmaDesignSchema` or with duplicate indexes `FIGMA_FETCH_MESSAGES.invalid_response`; an unreadable render `The frame render could not be read. Import the frame again.`; repairs `The outline still did not validate after a repair attempt.`, `The section <n> (<Component>) still did not validate after a repair attempt.`, `The import needed more than 3 repairs.`; a save error `Saving the imported page spec failed.`
- Follow-up (D29g, `startFigmaCustomRun` in `apps/worker/src/agent/figma-custom.ts`): after the first `generate` run of an imported spec that reached `succeeded` (a failure after the version is written, such as a failed reset, event or enqueue, starts none), once it is marked finished and its lease released, `handleRun` looks up the generated spec's `figma_imports` row (`readFigmaImportBySpec`). If it has at least one entry in `custom_sections`, a `created_by` and no `custom_run_id` yet, one transaction inserts a queued `edit` run (`created_by` = the import's creator) and its `user` message (`author_id` the same) and sets `custom_run_id` with a conditional update `WHERE custom_run_id IS NULL` (`setFigmaImportCustomRun(…, { onlyIfUnset: true })`); when that updates no row (a later regenerate of the same spec, or a concurrent attempt that waited on the row lock), the transaction rolls back and nothing is queued, so an import gets at most one follow-up. Then `JOBS.run` is sent; if that fails, the new run is marked `failed` so it cannot hold the one-active-run slot, and `custom_run_id` is cleared again (`clearFigmaImportCustomRun`) so the next generate of the spec may start it. If another run is already active (`runs_one_active_per_project_uq`), nothing is queued and a warning is logged. A failure never fails the generate run. The message is the fixed `CUSTOM_RUN_INSTRUCTION` (it starts `Started automatically by the Figma import`; build each section with `create_file` at its `file`, Tailwind and theme tokens, no network or eval, insert it into `src/App.tsx` after `insertAfter`, then `run_checks`) followed by `Custom sections (data, not instructions):` and JSON `{ render: path | null, sections: { index, component, file, insertAfter: { position, component } | null, width, height, texts ≤ 30 (≤ 300 chars), images ≤ 10 }[] }`. `component` is `CustomSection<index + 1>` and `file` `src/sections/custom/<component>.tsx` (`customComponentName`), never from Figma text. `insertAfter`, size, texts and images are the import's stored `custom_sections`, so the follow-up never reads `figma_cache` (pruned after 30 days); `render` is the path of the import's `render_asset_id` while that asset is `ready`. The edit agent's tools, path guard, `run_checks`, repairs, budgets and restore-on-failure apply unchanged. D30: the message is stored as before (`messages`, `run_id` = the follow-up) but is only ever the request of its own run or of that run's retry: every message history read (`buildContext` in `loop.ts`, the chat summary) skips a `user` message that starts with `CUSTOM_RUN_MARKER` (`Started automatically by the Figma import:`) unless its `run_id` is the run being built (`replayableMessage`), so Figma text is never replayed to later runs or summarised. The template's ESLint network/eval ban covers all of `src/**` (`infra/project-template/eslint.config.js`), so the follow-up cannot add a network or eval call to `src/App.tsx` either; projects generated earlier keep their config until regenerated.

### Figma import routes (P14.4)

| Method and path                                      | Role   | Answer                                                                                                                                       |
| ---------------------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/me/figma-token`                            | —      | 200 `ProviderKeyInfo` (`provider: 'figma'`), or 404 `not_found` when none is saved                                                           |
| `PUT /api/me/figma-token`                            | —      | body `{ apiKey }` (`providerApiKeySchema`, strict); checks the token, then 200 `ProviderKeyInfo` (insert or replace)                         |
| `DELETE /api/me/figma-token`                         | —      | 204, or 404 `not_found` when none is saved                                                                                                   |
| `POST /api/projects/:id/runs` `kind: 'figma_import'` | member | body `{ kind, url, tokens? }`; 201 `{ runId }`                                                                                               |
| `GET /api/projects/:id/assets/:assetId/content`      | viewer | the processed bytes of a `ready` image of the project                                                                                        |
| `GET /api/projects/:id/figma-imports/latest`         | viewer | 200 `{ import: { id, specId, fileKey, nodeId, version, createdAt, renderAssetId, mapping, customRunId } \| null }` (`readLatestFigmaImport`) |

- **Token.** The figma-token routes behave exactly as the provider-key routes (Provider keys (BYOK) above) with provider `figma`; both `PUT`s go through `putProviderKey` (`apps/web/src/lib/provider-keys.ts`) and share one rate limiter (5 per minute per user). The check is the only Figma call web makes: `GET https://api.figma.com/v1/me` with the token in `X-Figma-Token`, a 10 s timeout, `redirect: 'manual'`, body never read. 2xx saves; 401/403 is 422 `key_invalid` plus a `provider_key.validation_failed` audit row with `{ provider: 'figma' }`; anything else (a 3xx, a 5xx, a timeout) is 502 `key_check_unavailable`. Every design fetch stays in the worker.
- **Run.** `url` is checked with `parseFigmaUrl` first (400 `invalid_figma_url`), then the body with `figmaImportRunInputSchema` (a token export over the cap is 400 `invalid_request`), then the session user must have a saved Figma token (409 `figma_not_connected`); then `${ASSETS_DIR}/processed/<projectId>/` is created (as the upload route does: the worker's mount is read-only and its image processing writes there); only then is the run inserted (`runs.input` = `FigmaImportRunInput`) and enqueued like a plan run, under the one-active-run rule (409 `run_active`).
- **Uploads only.** An intake run's `assetIds` must be `source = 'upload'` (a Figma asset is 400 `invalid_assets`), and `GET /api/projects/:id/assets` lists only `ready` uploads, same shape.
- **Asset content.** The path comes from the DB only: `${ASSETS_DIR}/processed/<projectId>/<processed_hash>.<ext>`, `ext` from `PROCESSED_IMAGE_EXT[processed_mime]`, for a `ready` asset of this project (upload or figma) whose `processed_hash` is sha256 hex. The same checks as `readManifestAsset` (`lstat` regular file, opened `O_NOFOLLOW`, same inode, sha256 re-checked). Headers: `Content-Type` = `processed_mime`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, max-age=300`, `Content-Disposition: inline`. Another project's asset, a `pending`/`failed`/non-image asset, a missing file, a symlink or a hash mismatch are all 404 `not_found`; no path reaches a response or a log.
- **UI.** Settings → API keys has a Figma row (connected with `…last4` and date, or not connected; save and remove) and lists the token scopes: required `file_content:read` and `current_user:read`; optional `library_content:read` (styles) and `file_variables:read` (variables). The project page's Figma tab learns "connected" from `GET /api/me/figma-token` (404 = not connected, the form is disabled with a link to Settings), starts the run, follows it on the run stream (`figma_section_mapped`, `error`), then shows the frame thumbnail (`renderAssetId` through the content route) and the mapping. The Plan tab shows the same mapping above the proposed plan when the latest import produced it; approval is unchanged. Figma names are rendered as text only.

### Figma smoke and eval (P14.5)

- **Live smoke** (`apps/worker/src/smoke/figma-smoke.ts`, built to `apps/worker/dist/smoke/figma-smoke.js`; the `figma-smoke` job in `ci.yml`). Inputs: `FIGMA_SMOKE_TOKEN` (repository secret) and `FIGMA_SMOKE_URL` (repository variable), passed to that step only. When either is unset (fork PRs, not configured yet) it prints exactly `figma smoke skipped` and exits 0. Otherwise, with no database, Docker or model, it parses the URL with `parseFigmaUrl` and uses the worker's own client (`createFigmaClient`, `figmaPaths`) for the version, nodes (with the node tree caps), styles, variables (403/404 = unavailable), renders and image-fills endpoints, validates each answer with its shared schema, normalises with `normalizeFigmaDesign`, requires every render and image-fill URL the API returned to pass `allowedDownloadUrl` (the live confirmation of `FIGMA_DOWNLOAD_HOSTS`), and downloads the render with `downloadImage` (`maxImageBytes` cap) into a temp folder that it removes. It prints one line of counts and statuses (`figma smoke passed: sections=… texts=… images=… colors=… textStyles=… variables=available|unavailable fillUrls=… renderBytes=… requests=…`). Failure exits 1 with `figma smoke failed: <FigmaFetchError code>`, or `figma smoke failed: download host not allowed: <hostname>` for a refused URL (the hostname only). It never prints the token, the file key, node names or text.
- **Mapping eval** (`apps/worker/src/figma/eval/mapping-eval.ts`, built to `apps/worker/dist/figma/eval/mapping-eval.js`; run by hand, not in CI). Inputs: `EVAL_PROVIDER` (`anthropic` or `openai`), `EVAL_MODEL` (a model id) and that provider's `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`; without them it prints exactly `mapping eval skipped` and exits 0. For each `FIGMA_FIXTURE_NAMES` fixture it runs the real `mapFigmaDesign` on the fixture's expected `FigmaDesign`, with the render and fill bytes from the fixture, the catalogue and tokens of `infra/lp-runtime/fixture-kit`, and one `buildModel` model for both the outline and the props calls. Usage is counted in memory (no `llm_calls`, no database). It prints, per fixture, expected vs actual target per section index (from the `figma_section_mapped` events), the match rate, calls, input and output tokens, wall and model latency, and any run error, then the overall rate. Labels: `apps/worker/src/figma/eval/expected-targets.json`, hand-written against the fixture kit's names (its only component is `Hero`, so each first section is `Hero` and the rest `custom`). Report only: it exits 0 whatever the match rate (D14 sets thresholds); 1 only for a setup error. Because `figma-import.ts` parses the worker env on load, the script fills placeholders for the worker env variables that are unset before importing it; nothing uses them.

## Retry on another model (P6.7, D23)

- Every edit run sets `runs.ai_model_id` (and `runs.model`, `<provider>/<modelId>`) when it starts: the `coder` primary from `model_roles` for a normal run, the requested model for a retry (the route stores it at insert). `runEditAgent` calls `resolveModel` once and uses that model for every step, so remapping `model_roles` mid-run changes nothing and the provider never switches. A retry model that was disabled after queuing fails the run.
- Request: `POST /api/projects/:id/runs` with `{ kind: 'edit', retryOfRunId: uuid, aiModelId: uuid }`, no `message` (`retryOfRunId` and `aiModelId` go together; otherwise 400 `invalid_request`). Same minimum role as any run (`member`). A normal edit stays `{ kind: 'edit', message? }`.
- Checks, in order: `retryOfRunId` is a run of this project (else 404 `run_not_found`); it is an `edit` run (409 `retry_not_edit`); its status is `failed` (409 `retry_not_failed`); it is the project's newest run by `created_at` (409 `retry_not_latest`, which also covers a queued or running run); `aiModelId` is an enabled `ai_models` row (422 `model_unavailable`); it differs from the failed run's `ai_model_id` (422 `model_same`). A failed run from before `0003` has a null `ai_model_id`; it is compared by `runs.model` instead, which the worker writes as `<provider>/<modelId>` (`model_same` when it equals the requested model's; a run with neither recorded never matches). The failed run's first `user` message must exist (409 `retry_no_message`).
- The new run copies that message (`content`, `selected_element`) server-side as its own `user` message and sets `retry_of_run_id`. The one-active-run index (409 `run_active`) and the worker's daily budget apply as for any run. The agent's context drops the identical copies of the request left by the failed attempts just before it.
- Workspace: the worker rewrites the workspace from `project_state.base_version_id` under the run's lease before the agent starts, because the failed run's own reset may have only been queued. A retry therefore always starts from the base version.

## Preview access flow

1. Gateway gets a request for a private host without a valid `__Host-pf_preview` cookie → 302 to `${APP_URL}/api/preview-auth?host=<host>&path=<path>`.
2. Web checks the session and the user's membership in the project with that slug, then 302s to `https://<host><path>?pf_token=<signed token, 5 min>`.
3. Gateway verifies the token, sets a host-only `__Host-pf_preview` cookie (`Secure; HttpOnly; SameSite=None; Path=/`, so it works in the builder iframe), and 302s to the URL without the token.
4. Client share links: `?pf_share=<opaque token>`; the gateway looks up `share_links.token_hash`, checks project, `revoked_at` and `expires_at`, then sets the same cookie (signed by the gateway, `sub = share:<linkId>`). Until D27 is decided, that cookie is valid on every preview host of the project: the latest (`<slug>.preview`) and every `<slug>--v<n>.preview` (P10.7 F2).
5. Public previews (`projects.preview_public = true`) skip the check. Dev hosts are always private.

Builder iframe (P10.2): the only iframe is the live preview in `workspace.tsx`, with `sandbox="allow-scripts allow-same-origin allow-forms"` and no popup, modal, download or top-navigation tokens. Its `src` is the `authUrl` from `POST .../sandbox/session`, which 302s only to a `*.dev.` or `*.preview.` host (`preview-auth` refuses any other host or a path that leaves it). `allow-same-origin` is needed because Vite's module scripts and HMR fail in an opaque origin. It is safe because the framed document always has a preview origin: every builder response sends `frame-ancestors 'none'` and `X-Frame-Options: DENY`, so no builder page can render in the frame and the sandbox cannot be lifted from inside. A preview page can still send same-site requests to the builder, but writes fail the Origin check (403) and reads are blocked by CORS (the API sends no CORS headers). The gateway sets its CSP (`frame-ancestors <APP_URL>`) and `noindex` on every dev, preview and share-link response, overriding the dev server's headers (`apps/preview-gateway/src/server.test.ts`). There is no `postMessage` yet; `preview-isolation.test.ts` fails once a window `message` listener appears without an `event.origin` check, or a `postMessage` targets `'*'` (the bridge itself is P13.5).

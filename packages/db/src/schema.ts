import {
  ASSET_SOURCES,
  ASSET_STATUSES,
  FIGMA_CACHE_KINDS,
  DEV_SLOT_STATUSES,
  MODEL_ROLES,
  PROJECT_ROLES,
  RUN_KINDS,
  RUN_STATUSES,
  VERSION_SOURCES,
} from '@page-flow/shared';
import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => ts('created_at').notNull().defaultNow();
const updatedAt = () =>
  ts('updated_at')
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());
const projectId = () =>
  uuid('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'cascade' });

export const runKind = pgEnum('run_kind', RUN_KINDS);
export const runStatus = pgEnum('run_status', RUN_STATUSES);
export const modelRole = pgEnum('model_role', MODEL_ROLES);
export const projectRole = pgEnum('project_role', PROJECT_ROLES);
export const versionSource = pgEnum('version_source', VERSION_SOURCES);
export const assetStatus = pgEnum('asset_status', ASSET_STATUSES);
export const devSlotStatus = pgEnum('dev_slot_status', DEV_SLOT_STATUSES);
export const assetSource = pgEnum('asset_source', ASSET_SOURCES);
export const pageSpecStatus = pgEnum('page_spec_status', ['proposed', 'approved']);
export const messageRole = pgEnum('message_role', ['user', 'assistant']);
export const deploymentStatus = pgEnum('deployment_status', [
  'queued',
  'building',
  'ready',
  'failed',
  'pruned', // files deleted by the `prune` job (D17); the row stays as history
]);

// Field keys must match Better Auth 1.7's drizzle adapter.

export const user = pgTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  role: text('role').notNull().default('member'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const session = pgTable(
  'session',
  {
    id: text('id').primaryKey(),
    expiresAt: ts('expires_at').notNull(),
    token: text('token').notNull().unique(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  (t) => [index('session_user_id_idx').on(t.userId)],
);

export const account = pgTable(
  'account',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: ts('access_token_expires_at'),
    refreshTokenExpiresAt: ts('refresh_token_expires_at'),
    scope: text('scope'),
    password: text('password'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('account_user_id_idx').on(t.userId)],
);

export const verification = pgTable(
  'verification',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: ts('expires_at').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('verification_identifier_idx').on(t.identifier)],
);

export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull().unique(),
    name: text('name').notNull(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => user.id),
    kitVersion: text('kit_version').notNull(),
    previewPublic: boolean('preview_public').notNull().default(false),
    standingNotes: text('standing_notes'),
    chatSummary: text('chat_summary'),
    createdAt: createdAt(),
  },
  (t) => [index('projects_owner_id_idx').on(t.ownerId)],
);

export const projectMembers = pgTable(
  'project_members',
  {
    projectId: projectId(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    role: projectRole('role').notNull().default('member'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.userId] }),
    index('project_members_user_id_idx').on(t.userId),
  ],
);

export const projectState = pgTable('project_state', {
  projectId: uuid('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  baseVersionId: uuid('base_version_id').references((): AnyPgColumn => versions.id, {
    onDelete: 'set null',
  }),
  dirty: boolean('dirty').notNull().default(false),
  writer: text('writer'),
  leaseExpiresAt: ts('lease_expires_at'),
  // D26: what the last sandbox-start answered; null until a session is first requested.
  devSlot: devSlotStatus('dev_slot'),
  devSlotAt: ts('dev_slot_at'),
  updatedAt: updatedAt(),
});

export const assets = pgTable(
  'assets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: projectId(),
    hash: text('hash').notNull(),
    size: integer('size').notNull(),
    mime: text('mime').notNull(),
    filename: text('filename').notNull(),
    // `raw/<projectId>/<hash>.<ext>` for uploads. Figma rows keep no raw file and store the marker
    // `figma:<fileKey>/<imageRef|render>`; the colon keeps it from ever resolving under raw/, and code that reads
    // raw bytes must refuse `source = 'figma'`.
    path: text('path').notNull(),
    source: assetSource('source').notNull().default('upload'),
    // Only `ready` assets are listed or served; a new upload waits for the worker's `asset-process` job.
    status: assetStatus('status').notNull().default('pending'),
    // `hash` stays the raw upload's sha256; these describe the served bytes and are set on `ready`.
    processedHash: text('processed_hash'),
    processedMime: text('processed_mime'),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    index('assets_project_id_hash_idx').on(t.projectId, t.hash),
    // One Figma asset per downloaded image per project, so a re-import reuses it (insertFigmaAsset).
    uniqueIndex('assets_figma_project_id_hash_uq')
      .on(t.projectId, t.hash)
      .where(sql`${t.source} = 'figma'`),
  ],
);

export const briefs = pgTable(
  'briefs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: projectId(),
    revision: integer('revision').notNull(),
    content: jsonb('content').notNull(),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [unique('briefs_project_id_revision_uq').on(t.projectId, t.revision)],
);

export const pageSpecs = pgTable(
  'page_specs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: projectId(),
    briefId: uuid('brief_id').references(() => briefs.id, { onDelete: 'set null' }),
    plan: jsonb('plan').notNull(),
    status: pageSpecStatus('status').notNull().default('proposed'),
    approvedBy: text('approved_by').references(() => user.id, { onDelete: 'set null' }),
    approvedAt: ts('approved_at'),
    createdAt: createdAt(),
  },
  (t) => [index('page_specs_project_id_idx').on(t.projectId)],
);

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: projectId(),
    runId: uuid('run_id').references((): AnyPgColumn => runs.id, { onDelete: 'set null' }),
    role: messageRole('role').notNull(),
    content: text('content').notNull(),
    selectedElement: jsonb('selected_element'),
    authorId: text('author_id').references(() => user.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('messages_project_id_created_at_idx').on(t.projectId, t.createdAt)],
);

export const runs = pgTable(
  'runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: projectId(),
    kind: runKind('kind').notNull(),
    status: runStatus('status').notNull().default('queued'),
    model: text('model'),
    // The registry model fixed at run start (D23); never changes during the run.
    aiModelId: uuid('ai_model_id').references((): AnyPgColumn => aiModels.id),
    // Set on a retry (D23): the failed run this one retries.
    retryOfRunId: uuid('retry_of_run_id').references((): AnyPgColumn => runs.id, {
      onDelete: 'set null',
    }),
    // Kind-specific; read back through that kind's schema (intake: intakeRunInputSchema).
    input: jsonb('input'),
    baseVersionId: uuid('base_version_id').references((): AnyPgColumn => versions.id, {
      onDelete: 'set null',
    }),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    error: text('error'),
    maxSteps: integer('max_steps'),
    maxTokens: integer('max_tokens'),
    maxCostUsd: numeric('max_cost_usd', { precision: 12, scale: 6 }),
    steps: integer('steps').notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cachedTokens: integer('cached_tokens').notNull().default(0),
    costUsd: numeric('cost_usd', { precision: 12, scale: 6 }).notNull().default('0'),
    createdAt: createdAt(),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
  },
  (t) => [
    index('runs_project_id_created_at_idx').on(t.projectId, t.createdAt),
    uniqueIndex('runs_one_active_per_project_uq')
      .on(t.projectId)
      .where(sql`${t.status} in ('queued', 'running')`),
  ],
);

export const llmCalls = pgTable(
  'llm_calls',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cachedTokens: integer('cached_tokens').notNull().default(0),
    costUsd: numeric('cost_usd', { precision: 12, scale: 6 }).notNull().default('0'),
    latencyMs: integer('latency_ms').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('llm_calls_run_id_idx').on(t.runId),
    index('llm_calls_created_at_idx').on(t.createdAt),
  ],
);

export const runEvents = pgTable(
  'run_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    type: text('type').notNull(),
    payload: jsonb('payload').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('run_events_run_id_seq_uq').on(t.runId, t.seq),
    index('run_events_created_at_idx').on(t.createdAt),
  ],
);

export const versions = pgTable(
  'versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: projectId(),
    parentId: uuid('parent_id').references((): AnyPgColumn => versions.id),
    number: integer('number').notNull(),
    source: versionSource('source').notNull(),
    /** path → file content hash */
    manifest: jsonb('manifest').$type<Record<string, string>>().notNull(),
    summary: text('summary'),
    authorId: text('author_id').references(() => user.id, { onDelete: 'set null' }),
    commitSha: text('commit_sha'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('versions_project_id_number_uq').on(t.projectId, t.number),
    // NULLS NOT DISTINCT so only one root (parent_id null) per project; keeps history linear. Needs PG 15+.
    unique('versions_project_id_parent_id_uq').on(t.projectId, t.parentId).nullsNotDistinct(),
  ],
);

export const fileContents = pgTable(
  'file_contents',
  {
    projectId: projectId(),
    hash: text('hash').notNull(),
    content: text('content').notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.hash] })],
);

export const githubRepos = pgTable(
  'github_repos',
  {
    projectId: uuid('project_id')
      .primaryKey()
      .references(() => projects.id, { onDelete: 'cascade' }),
    owner: text('owner').notNull(),
    name: text('name').notNull(),
    defaultBranch: text('default_branch').notNull().default('main'),
    lastSyncedVersionId: uuid('last_synced_version_id').references(() => versions.id, {
      onDelete: 'set null',
    }),
    outOfSync: boolean('out_of_sync').notNull().default(false),
    createdAt: createdAt(),
  },
  // The push webhook finds the project by owner/name.
  (t) => [unique('github_repos_owner_name_uq').on(t.owner, t.name)],
);

export const deployments = pgTable(
  'deployments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: projectId(),
    versionId: uuid('version_id')
      .notNull()
      .references(() => versions.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    status: deploymentStatus('status').notNull().default('queued'),
    pinned: boolean('pinned').notNull().default(false),
    error: text('error'),
    createdAt: createdAt(),
    finishedAt: ts('finished_at'),
  },
  (t) => [
    index('deployments_project_id_idx').on(t.projectId),
    index('deployments_version_id_idx').on(t.versionId),
  ],
);

export const shareLinks = pgTable(
  'share_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: projectId(),
    tokenHash: text('token_hash').notNull().unique(),
    // The version whose preview build this link keeps (D12). Null on links made before migration 0003.
    versionId: uuid('version_id').references(() => versions.id, { onDelete: 'set null' }),
    label: text('label'),
    expiresAt: ts('expires_at').notNull(),
    revokedAt: ts('revoked_at'),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    index('share_links_project_id_idx').on(t.projectId),
    index('share_links_version_id_idx').on(t.versionId),
  ],
);

export const aiModels = pgTable(
  'ai_models',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: text('provider').notNull(),
    modelId: text('model_id').notNull(),
    capabilities: jsonb('capabilities').notNull().default({}),
    inputPricePerMtok: numeric('input_price_per_mtok', { precision: 12, scale: 6 }).notNull(),
    outputPricePerMtok: numeric('output_price_per_mtok', { precision: 12, scale: 6 }).notNull(),
    cachedInputPricePerMtok: numeric('cached_input_price_per_mtok', { precision: 12, scale: 6 }),
    shutdownAt: ts('shutdown_at'),
    enabled: boolean('enabled').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [unique('ai_models_provider_model_id_uq').on(t.provider, t.modelId)],
);

export const modelRoles = pgTable('model_roles', {
  role: modelRole('role').primaryKey(),
  aiModelId: uuid('ai_model_id')
    .notNull()
    .references(() => aiModels.id),
  updatedAt: updatedAt(),
});

export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    actorId: text('actor_id'), // no FK: also 'system' or 'share:<linkId>'
    action: text('action').notNull(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    data: jsonb('data'),
    createdAt: createdAt(),
  },
  (t) => [
    index('audit_log_project_id_idx').on(t.projectId),
    index('audit_log_created_at_idx').on(t.createdAt),
  ],
);

// Bring-your-own provider keys: AES-256-GCM under PROVIDER_KEY_SECRET (`key_version`), base64 fields.
// Only web (encrypt) and the worker (decrypt) can read them; `last4` is the only part ever shown again.
export const userProviderKeys = pgTable(
  'user_provider_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    ciphertext: text('ciphertext').notNull(),
    iv: text('iv').notNull(),
    authTag: text('auth_tag').notNull(),
    keyVersion: integer('key_version').notNull(),
    last4: text('last4').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [unique('user_provider_keys_user_id_provider_uq').on(t.userId, t.provider)],
);

// D29: one row per Figma import run, linking the proposed spec to the per-section mapping shown for review.
export const figmaImports = pgTable(
  'figma_imports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: projectId(),
    runId: uuid('run_id').references(() => runs.id, { onDelete: 'set null' }),
    pageSpecId: uuid('page_spec_id')
      .unique('figma_imports_page_spec_id_uq')
      .references(() => pageSpecs.id, { onDelete: 'set null' }),
    fileKey: text('file_key').notNull(),
    nodeId: text('node_id').notNull(),
    version: text('version').notNull(),
    // FigmaMapping; always re-parsed with figmaMappingSchema.
    mapping: jsonb('mapping').notNull(),
    renderAssetId: uuid('render_asset_id').references(() => assets.id, { onDelete: 'set null' }),
    // FigmaCustomSections (D29g): what the follow-up edit run builds, kept here because figma_cache is pruned.
    // Always re-parsed with figmaCustomSectionsSchema.
    customSections: jsonb('custom_sections').notNull().default([]),
    // D29g: the follow-up edit run that builds the custom sections.
    customRunId: uuid('custom_run_id').references(() => runs.id, { onDelete: 'set null' }),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('figma_imports_project_id_created_at_idx').on(t.projectId, t.createdAt)],
);

// D29d: validated Figma answers, scoped to the project (a project never reads another's cache) and to the file
// version, so a new version is a miss. Every import re-reads the version with the creator's token first.
export const figmaCache = pgTable(
  'figma_cache',
  {
    projectId: projectId(),
    fileKey: text('file_key').notNull(),
    version: text('version').notNull(),
    nodeId: text('node_id').notNull().default(''), // '' for file-level answers
    kind: text('kind').notNull(),
    body: jsonb('body').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.fileKey, t.version, t.nodeId, t.kind] }),
    index('figma_cache_created_at_idx').on(t.createdAt),
    check(
      'figma_cache_kind_ck',
      sql.raw(`kind in (${FIGMA_CACHE_KINDS.map((k) => `'${k}'`).join(', ')})`),
    ),
  ],
);

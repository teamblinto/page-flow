import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { briefs, createDb, user } from '@page-flow/db';
import { PAGE_BRIEF_SCHEMA_VERSION } from '@page-flow/shared';
import { route } from './api';
import { putBriefBody, writeBrief } from './briefs';
import { createProject } from './projects';

const userId = randomUUID();
const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('./auth', () => ({ getSession: async () => ({ user: { id: userId } }) }));
vi.mock('./db', () => ({ getDb: () => holder.db }));

const testEnv = {
  DATABASE_URL: 'postgres://localhost/test',
  APP_URL: 'http://localhost:3000',
  ROOT_DOMAIN: 'localhost',
  BETTER_AUTH_SECRET: 'x'.repeat(32),
  GOOGLE_CLIENT_ID: 'id',
  GOOGLE_CLIENT_SECRET: 'secret',
  GOOGLE_WORKSPACE_DOMAIN: 'example.com',
  PREVIEW_TOKEN_SECRET: 'y'.repeat(32),
  GITHUB_WEBHOOK_SECRET: 'hook',
  WORKSPACES_DIR: '/tmp/ws',
  ASSETS_DIR: '/tmp/assets',
  LP_KIT_VERSION: '1.4.0',
};

const validBrief = {
  schemaVersion: PAGE_BRIEF_SCHEMA_VERSION,
  businessName: 'Acme',
  summary: 'We sell anvils.',
  goal: 'Book a demo',
  primaryCta: { label: 'Book', href: 'https://acme.example/demo' },
};

const invalid: [string, unknown][] = [
  ['an unknown key', { ...validBrief, extra: 1 }],
  ['a missing businessName', { ...validBrief, businessName: undefined }],
  [
    'a javascript: CTA href',
    { ...validBrief, primaryCta: { label: 'x', href: 'javascript:alert(1)' } },
  ],
];

describe('putBriefBody', () => {
  it('accepts a valid brief', () => {
    expect(putBriefBody.safeParse({ content: validBrief }).success).toBe(true);
  });

  it.each(invalid)('rejects %s', (_, content) => {
    expect(putBriefBody.safeParse({ content }).success).toBe(false);
  });
});

// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('PUT /api/projects/:id/brief', () => {
  const { db, pool } = createDb(url ?? '');
  holder.db = db;
  let projectId = '';
  // Mirrors the route file, which vitest cannot import because of the `@/` alias.
  const PUT = route({ minRole: 'member', body: putBriefBody }, async ({ params, user, body }) =>
    Response.json({
      brief: await writeBrief(db, {
        projectId: params.id!,
        userId: user.id,
        content: body.content,
      }),
    }),
  );
  const put = (content: unknown) =>
    PUT(
      new Request(`http://localhost:3000/api/projects/${projectId}/brief`, {
        method: 'PUT',
        headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
        body: JSON.stringify({ content }),
      }),
      { params: Promise.resolve({ id: projectId }) },
    );
  const revisions = async () =>
    (await db.select().from(briefs).where(eq(briefs.projectId, projectId))).length;

  beforeAll(async () => {
    for (const [k, v] of Object.entries(testEnv)) vi.stubEnv(k, v);
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
    const p = await createProject(db, {
      name: 'B',
      slug: `b-${userId.slice(0, 8)}`,
      ownerId: userId,
    });
    projectId = p.id;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool.end();
  });

  it('writes a new revision for a valid brief', async () => {
    const first = await put(validBrief);
    expect(first.status).toBe(200);
    expect((await first.json()).brief.revision).toBe(1);
    const second = await put(validBrief);
    expect((await second.json()).brief.revision).toBe(2);
    const [row] = await db
      .select()
      .from(briefs)
      .where(and(eq(briefs.projectId, projectId), eq(briefs.revision, 2)));
    expect(row!.content).toMatchObject({ businessName: 'Acme', keyMessages: [] });
  });

  it.each(invalid)('returns 400 and writes nothing for %s', async (_, content) => {
    const before = await revisions();
    const res = await put(content);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_request');
    expect(await revisions()).toBe(before);
  });
});

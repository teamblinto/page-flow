// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { createHmac, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, githubRepos, projects, user } from '@page-flow/db';
import { POST } from './route';

const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/lib/env', () => ({ env: () => ({ GITHUB_WEBHOOK_SECRET: 'hook' }) }));
vi.mock('@/lib/db', () => ({ getDb: () => holder.db }));

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('POST /api/webhooks/github', () => {
  const { db, pool } = createDb(url ?? '');
  holder.db = db;
  const userId = randomUUID();

  async function repo() {
    const slug = `w-${randomUUID().slice(0, 8)}`;
    const [p] = await db
      .insert(projects)
      .values({ slug, name: 'Hook', ownerId: userId, kitVersion: '0.0.0-fixture' })
      .returning();
    await db.insert(githubRepos).values({ projectId: p!.id, owner: 'acme', name: slug });
    return { projectId: p!.id, slug };
  }

  function push(slug: string, messages: string[], extra: Record<string, unknown> = {}) {
    const raw = JSON.stringify({
      ...extra,
      ref: 'refs/heads/main',
      after: 'abc',
      repository: { name: slug, owner: { login: 'acme' } },
      pusher: { name: 'someone' },
      commits: messages.map((message) => ({ message })),
    });
    const sig = `sha256=${createHmac('sha256', 'hook').update(raw).digest('hex')}`;
    return POST(
      new Request('http://localhost/api/webhooks/github', {
        method: 'POST',
        headers: { 'x-github-event': 'push', 'x-hub-signature-256': sig },
        body: raw,
      }),
    );
  }

  const outOfSync = async (projectId: string) =>
    (await db.select().from(githubRepos).where(eq(githubRepos.projectId, projectId)))[0]!.outOfSync;

  beforeAll(async () => {
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
  });
  afterAll(async () => {
    await pool.end();
  });

  it('leaves the repo in sync for builder commits', async () => {
    const { projectId, slug } = await repo();
    const res = await push(slug, [
      'Generated page\n\nBuilder-Version: 1',
      'Version 2\n\nBuilder-Version: 2',
    ]);
    expect(res.status).toBe(204);
    expect(await outOfSync(projectId)).toBe(false);
  });

  it('marks the repo out of sync when one commit lacks the trailer', async () => {
    const { projectId, slug } = await repo();
    await push(slug, ['Version 1\n\nBuilder-Version: 1', 'hotfix from a laptop']);
    expect(await outOfSync(projectId)).toBe(true);
  });

  it.each([['forced'], ['deleted']])(
    'marks the repo out of sync for a %s push with no commits',
    async (flag) => {
      const { projectId, slug } = await repo();
      await push(slug, [], { [flag]: true });
      expect(await outOfSync(projectId)).toBe(true);
    },
  );

  it('rejects a bad signature', async () => {
    const res = await POST(
      new Request('http://localhost/api/webhooks/github', {
        method: 'POST',
        headers: { 'x-github-event': 'push', 'x-hub-signature-256': 'sha256=00' },
        body: '{}',
      }),
    );
    expect(res.status).toBe(401);
  });
});

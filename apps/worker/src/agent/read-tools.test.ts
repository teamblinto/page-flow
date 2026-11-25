// The list_assets isolation test runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { randomUUID } from 'node:crypto';
import type { ToolExecutionOptions, ToolSet } from 'ai';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assets, createDb, projects, user, type Db } from '@page-flow/db';
import { createReadTools } from './read-tools.js';

vi.mock('../env.js', () => ({ env: {} }));
vi.mock('../kit/catalog.js', () => ({
  loadCatalog: vi.fn(async (kitVersion: string) => ({
    kitVersion,
    components: [
      {
        name: 'Hero',
        whenToUse: 'Top of the page.',
        propsSchema: { type: 'object', properties: { headline: { type: 'string' } } },
        exampleProps: { headline: 'Spring sale' },
      },
    ],
  })),
}));

const opts = { toolCallId: 't', messages: [] } as unknown as ToolExecutionOptions;
const call = (tools: ToolSet, name: string, input: unknown) => tools[name]!.execute!(input, opts);

describe('read tools', () => {
  const tools = createReadTools({ db: {} as Db, projectId: randomUUID(), kitVersion: '1.0.0' });

  it('exposes exactly the read tool names', () => {
    expect(Object.keys(tools).sort()).toEqual(['get_catalog', 'get_component', 'list_assets']);
  });

  it('get_catalog lists names and when to use them, without schemas', async () => {
    expect(await call(tools, 'get_catalog', {})).toEqual({
      kitVersion: '1.0.0',
      components: [{ name: 'Hero', whenToUse: 'Top of the page.' }],
    });
  });

  it('get_component returns the full entry, and throws for an unknown name', async () => {
    expect(await call(tools, 'get_component', { name: 'Hero' })).toMatchObject({
      name: 'Hero',
      exampleProps: { headline: 'Spring sale' },
    });
    await expect(call(tools, 'get_component', { name: 'Nope' })).rejects.toThrow(/unknown/);
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('list_assets', () => {
  const { db, pool } = createDb(url ?? '');
  const userId = randomUUID();
  const ids: string[] = [];
  const hash = (c: string) => c.repeat(64);
  const row = (
    projectId: string,
    filename: string,
    extra: Partial<typeof assets.$inferInsert> = {},
  ) => ({
    projectId,
    hash: hash('0'),
    size: 10,
    mime: 'image/png',
    filename,
    path: `raw/${projectId}/${filename}`,
    ...extra,
  });

  beforeAll(async () => {
    await db.insert(user).values({ id: userId, name: 'O', email: `${userId}@example.com` });
    for (const name of ['mine', 'other']) {
      const [p] = await db
        .insert(projects)
        .values({
          slug: `la-${randomUUID().slice(0, 8)}`,
          name,
          ownerId: userId,
          kitVersion: '1.0.0',
        })
        .returning();
      ids.push(p!.id);
    }
    await db.insert(assets).values([
      row(ids[0]!, 'logo.png', {
        status: 'ready',
        processedHash: hash('a'),
        processedMime: 'image/webp',
      }),
      row(ids[0]!, 'pending.png'),
      row(ids[0]!, 'brief.pdf', { status: 'ready', mime: 'application/pdf' }),
      row(ids[1]!, 'theirs.png', {
        status: 'ready',
        processedHash: hash('b'),
        processedMime: 'image/png',
      }),
    ]);
  });

  afterAll(async () => {
    for (const id of ids) await pool.query('DELETE FROM projects WHERE id = $1', [id]);
    await pool.query('DELETE FROM "user" WHERE id = $1', [userId]);
    await pool.end();
  });

  it("returns only this project's ready images, never another project's", async () => {
    const mine = createReadTools({ db, projectId: ids[0]!, kitVersion: '1.0.0' });
    expect(await call(mine, 'list_assets', {})).toEqual({
      assets: [
        {
          path: `public/assets/${hash('a')}.webp`,
          filename: 'logo.png',
          mime: 'image/webp',
          size: 10,
        },
      ],
    });
    const other = createReadTools({ db, projectId: ids[1]!, kitVersion: '1.0.0' });
    const { assets: theirs } = (await call(other, 'list_assets', {})) as {
      assets: { filename: string }[];
    };
    expect(theirs.map((a) => a.filename)).toEqual(['theirs.png']);
  });
});

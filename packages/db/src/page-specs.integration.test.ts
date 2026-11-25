// Runs only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PAGE_SPEC_SCHEMA_VERSION, pageSpecSchema, type PageSpec } from '@page-flow/shared';
import {
  appendBriefRevision,
  createDb,
  insertPageSpec,
  pageSpecs,
  projects,
  user,
} from './index.js';

const url = process.env.TEST_DATABASE_URL;

const spec: PageSpec = {
  schemaVersion: PAGE_SPEC_SCHEMA_VERSION,
  sections: [{ component: 'Hero', props: { headline: 'Anvils' } }],
  theme: { color: { primary: { value: '#0050a8', original: '#0a84ff' } } },
};

describe.skipIf(!url)('page spec db contract', () => {
  const { db, pool } = createDb(url ?? '');
  const userId = randomUUID();
  let projectId = '';

  beforeAll(async () => {
    await db.insert(user).values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
    const [p] = await db
      .insert(projects)
      .values({ slug: `s-${userId.slice(0, 8)}`, name: 'S', ownerId: userId, kitVersion: '0.0.0' })
      .returning();
    projectId = p!.id;
  });

  afterAll(async () => {
    await pool.end();
  });

  it('stores a parsed spec as proposed', async () => {
    const { id } = await insertPageSpec(db, { projectId, briefId: null, spec });
    const [row] = await db.select().from(pageSpecs).where(eq(pageSpecs.id, id));
    expect(row).toMatchObject({ status: 'proposed', briefId: null, approvedBy: null });
    expect(pageSpecSchema.parse(row!.plan)).toEqual(spec);
  });

  it('rejects an invalid spec without writing', async () => {
    const bad = { ...spec, sections: [] };
    await expect(insertPageSpec(db, { projectId, briefId: null, spec: bad })).rejects.toThrow();
    const rows = await db.select().from(pageSpecs).where(eq(pageSpecs.projectId, projectId));
    expect(rows).toHaveLength(1);
  });

  it("links the project's own brief and rejects another project's brief", async () => {
    const own = await appendBriefRevision(db, { projectId, content: {}, createdBy: null });
    const { id } = await insertPageSpec(db, { projectId, briefId: own.id, spec });
    const [row] = await db.select().from(pageSpecs).where(eq(pageSpecs.id, id));
    expect(row).toMatchObject({ projectId, briefId: own.id, status: 'proposed' });
    expect(pageSpecSchema.parse(row!.plan)).toEqual(spec);

    const [other] = await db
      .insert(projects)
      .values({ slug: `o-${userId.slice(0, 8)}`, name: 'O', ownerId: userId, kitVersion: '0.0.0' })
      .returning();
    const foreign = await appendBriefRevision(db, {
      projectId: other!.id,
      content: {},
      createdBy: null,
    });
    await expect(insertPageSpec(db, { projectId, briefId: foreign.id, spec })).rejects.toThrow(
      /not in project/,
    );
    const rows = await db.select().from(pageSpecs).where(eq(pageSpecs.projectId, projectId));
    expect(rows).toHaveLength(2);
  });
});

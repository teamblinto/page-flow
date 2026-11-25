// DB tests run only with TEST_DATABASE_URL pointing at a migrated, disposable database.
import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { ZodError } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAdminCommand } from './cli/admin.js';
import {
  AdminError,
  aiModels,
  auditLog,
  createDb,
  mapRole,
  modelRoles,
  projectMembers,
  projects,
  user,
  type Db,
} from './index.js';

const url = process.env.TEST_DATABASE_URL;

describe('admin CLI argument validation', () => {
  const noDb = {} as Db;
  it.each([
    [
      [
        'model:add',
        '--provider',
        'deepseek',
        '--model',
        'x',
        '--input-price',
        '1',
        '--output-price',
        '1',
      ],
    ],
    [
      [
        'model:add',
        '--provider',
        'openai',
        '--model',
        'x',
        '--input-price',
        'cheap',
        '--output-price',
        '1',
      ],
    ],
    [['model:enable', '--provider', 'openai', '--model', 'x', '--role', 'coder']],
    [['role:map', '--role', 'boss', '--provider', 'openai', '--model', 'x']],
    [['member:add', '--project', 'p', '--email', 'not-an-email', '--role', 'admin']],
    [['member:add', '--project', 'p', '--email', 'a@b.co', '--role', 'owner']],
    [['nope']],
  ])('rejects %j', async (argv) => {
    await expect(runAdminCommand(noDb, argv, 'tester')).rejects.toBeInstanceOf(ZodError);
  });

  it('rejects unknown flags', async () => {
    await expect(runAdminCommand(noDb, ['model:enable', '--bogus', 'x'], 't')).rejects.toThrow(
      /Unknown option/,
    );
  });
});

describe.skipIf(!url)('admin CLI', () => {
  const { db, pool } = createDb(url ?? '');
  const tag = randomUUID().slice(0, 8);
  const anth = `claude-${tag}`;
  const oai = `gpt-${tag}`;
  const run = (...argv: string[]) => runAdminCommand(db, argv, 'tester');
  const lastAudit = async (action: string) => {
    const [row] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, action))
      .orderBy(desc(auditLog.id))
      .limit(1);
    return row!;
  };
  const model = (provider: string, modelId: string) =>
    db
      .select()
      .from(aiModels)
      .where(and(eq(aiModels.provider, provider), eq(aiModels.modelId, modelId)))
      .then((r) => r[0]!);

  const ownerId = randomUUID();
  const otherId = randomUUID();
  const ownerEmail = `${ownerId}@example.com`;
  const otherEmail = `${otherId}@example.com`;
  const slug = `adm-${tag}`;
  let projectId = '';
  // Uses `planner`, not `coder`: the worker's models.test maps `coder` in the same database in parallel.

  beforeAll(async () => {
    await db.insert(user).values([
      { id: ownerId, name: 'O', email: ownerEmail },
      { id: otherId, name: 'X', email: otherEmail },
    ]);
    const [p] = await db
      .insert(projects)
      .values({ slug, name: 'A', ownerId, kitVersion: '0.0.0' })
      .returning();
    projectId = p!.id;
    await db.insert(projectMembers).values({ projectId, userId: ownerId, role: 'admin' });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('model:add adds a disabled model and audits it', async () => {
    await run(
      'model:add',
      '--provider',
      'anthropic',
      '--model',
      anth,
      '--input-price',
      '3',
      '--output-price',
      '15',
      '--shutdown-at',
      '2027-06-01',
    );
    const row = await model('anthropic', anth);
    expect(row.enabled).toBe(false);
    expect(row.shutdownAt?.toISOString()).toBe('2027-06-01T00:00:00.000Z');
    const a = await lastAudit('model.change');
    expect(a.actorId).toBe('cli');
    expect(a.data).toMatchObject({ actor: 'tester', op: 'add', aiModelId: row.id, modelId: anth });

    await expect(
      run(
        'model:add',
        '--provider',
        'anthropic',
        '--model',
        anth,
        '--input-price',
        '1',
        '--output-price',
        '1',
      ),
    ).rejects.toBeInstanceOf(AdminError);
  });

  it('role:map refuses a disabled model', async () => {
    await expect(
      run('role:map', '--role', 'planner', '--provider', 'anthropic', '--model', anth),
    ).rejects.toThrow(/not enabled/);
  });

  it('switches a role (planner; coder works the same) to the second provider through the registry, audited', async () => {
    await run('model:enable', '--provider', 'anthropic', '--model', anth);
    expect((await model('anthropic', anth)).enabled).toBe(true);
    expect((await lastAudit('model.change')).data).toMatchObject({ op: 'enable', modelId: anth });
    await run('role:map', '--role', 'planner', '--provider', 'anthropic', '--model', anth);

    await run(
      'model:add',
      '--provider',
      'openai',
      '--model',
      oai,
      '--input-price',
      '1.25',
      '--output-price',
      '10',
      '--cached-input-price',
      '0.125',
    );
    await run('model:enable', '--provider', 'openai', '--model', oai, '--actor', 'ops@example.com');
    expect((await lastAudit('model.change')).data).toMatchObject({ actor: 'ops@example.com' });
    await run('role:map', '--role', 'planner', '--provider', 'openai', '--model', oai);

    const oaiRow = await model('openai', oai);
    const [mapped] = await db.select().from(modelRoles).where(eq(modelRoles.role, 'planner'));
    expect(mapped!.aiModelId).toBe(oaiRow.id);
    expect((await lastAudit('model.change')).data).toMatchObject({
      op: 'map_role',
      role: 'planner',
      aiModelId: oaiRow.id,
      previousAiModelId: (await model('anthropic', anth)).id,
    });
  });

  it('model:disable refuses a model mapped to a role, then works once unmapped', async () => {
    await expect(run('model:disable', '--provider', 'openai', '--model', oai)).rejects.toThrow(
      /mapped to role\(s\) planner/,
    );
    await run('role:map', '--role', 'planner', '--provider', 'anthropic', '--model', anth);
    await run('model:disable', '--provider', 'openai', '--model', oai);
    expect((await model('openai', oai)).enabled).toBe(false);
    expect((await lastAudit('model.change')).data).toMatchObject({ op: 'disable', modelId: oai });
  });

  it('role:map refuses a model whose provider the worker cannot build', async () => {
    await db.insert(aiModels).values({
      provider: 'deepseek',
      modelId: `ds-${tag}`,
      inputPricePerMtok: '1',
      outputPricePerMtok: '1',
      enabled: true,
    });
    const before = (await lastAudit('model.change')).id;
    await expect(
      run('role:map', '--role', 'vision', '--provider', 'deepseek', '--model', `ds-${tag}`),
    ).rejects.toBeInstanceOf(ZodError);
    // The helper checks again, for rows that did not come through model:add.
    await expect(
      mapRole(db, 'vision', { provider: 'deepseek', modelId: `ds-${tag}` }, 't'),
    ).rejects.toThrow(/not supported/);
    await expect(
      runAdminCommand(
        db,
        ['role:map', '--role', 'fast', '--provider', 'openai', '--model', 'nope'],
        't',
      ),
    ).rejects.toThrow(/does not exist/);
    expect((await lastAudit('model.change')).id).toBe(before);
  });

  it('member:add adds and re-roles members, audited with the project', async () => {
    await run('member:add', '--project', slug, '--email', otherEmail, '--role', 'member');
    let a = await lastAudit('member.change');
    expect(a.projectId).toBe(projectId);
    expect(a.data).toMatchObject({
      op: 'add',
      userId: otherId,
      role: 'member',
      previousRole: null,
    });

    await run('member:add', '--project', slug, '--email', otherEmail, '--role', 'admin');
    a = await lastAudit('member.change');
    expect(a.data).toMatchObject({ role: 'admin', previousRole: 'member' });

    await expect(
      run('member:add', '--project', slug, '--email', 'ghost@example.com', '--role', 'viewer'),
    ).rejects.toThrow(/does not exist/);
  });

  it('member:remove removes members but never the last admin', async () => {
    await run('member:remove', '--project', slug, '--email', otherEmail);
    const a = await lastAudit('member.change');
    expect(a.data).toMatchObject({ op: 'remove', userId: otherId, previousRole: 'admin' });
    const rows = await db
      .select()
      .from(projectMembers)
      .where(eq(projectMembers.projectId, projectId));
    expect(rows.map((r) => r.userId)).toEqual([ownerId]);

    await expect(run('member:remove', '--project', slug, '--email', ownerEmail)).rejects.toThrow(
      /last admin/,
    );
    await expect(
      run('member:add', '--project', slug, '--email', ownerEmail, '--role', 'member'),
    ).rejects.toThrow(/last admin/);
    await expect(run('member:remove', '--project', slug, '--email', otherEmail)).rejects.toThrow(
      /not a member/,
    );
    expect((await lastAudit('member.change')).id).toBe(a.id);
  });
});

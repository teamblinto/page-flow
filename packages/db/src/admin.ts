import { AI_PROVIDERS, type ModelRole, type ProjectRole } from '@page-flow/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from './client.js';
import { aiModels, auditLog, modelRoles, projectMembers, projects, user } from './schema.js';

/** A change the admin CLI refuses; nothing was written. */
export class AdminError extends Error {}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type ModelRef = { provider: string; modelId: string };

// audit_log.actor_id has no FK; CLI changes use 'cli' and keep the OS user in data.actor.
const CLI_ACTOR_ID = 'cli';

function writeAudit(
  tx: Tx,
  action: 'model.change' | 'member.change',
  actor: string,
  data: Record<string, unknown>,
  projectId?: string,
) {
  return tx
    .insert(auditLog)
    .values({ actorId: CLI_ACTOR_ID, action, projectId, data: { actor, ...data } });
}

function assertProvider(provider: string): asserts provider is keyof typeof AI_PROVIDERS {
  if (!Object.hasOwn(AI_PROVIDERS, provider)) {
    throw new AdminError(
      `provider ${provider} is not supported (allowed: ${Object.keys(AI_PROVIDERS).join(', ')})`,
    );
  }
}

async function findModel(tx: Tx, ref: ModelRef, lock = false) {
  const q = tx
    .select()
    .from(aiModels)
    .where(and(eq(aiModels.provider, ref.provider), eq(aiModels.modelId, ref.modelId)));
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw new AdminError(`model ${ref.provider}/${ref.modelId} does not exist`);
  return row;
}

/** Adds a registry row, disabled until `setModelEnabled`. */
export async function addModel(
  db: Db,
  input: ModelRef & {
    inputPricePerMtok: string;
    outputPricePerMtok: string;
    cachedInputPricePerMtok?: string;
    shutdownAt?: Date;
  },
  actor: string,
): Promise<{ id: string }> {
  assertProvider(input.provider);
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(aiModels)
      .values(input)
      .onConflictDoNothing()
      .returning({ id: aiModels.id });
    if (!row) throw new AdminError(`model ${input.provider}/${input.modelId} already exists`);
    await writeAudit(tx, 'model.change', actor, {
      op: 'add',
      aiModelId: row.id,
      ...input,
      shutdownAt: input.shutdownAt?.toISOString(),
    });
    return row;
  });
}

/** Disabling a model that a role still maps to is refused: map the role elsewhere first. */
export function setModelEnabled(
  db: Db,
  ref: ModelRef,
  enabled: boolean,
  actor: string,
): Promise<void> {
  return db.transaction(async (tx) => {
    const model = await findModel(tx, ref, true);
    if (!enabled) {
      const mapped = await tx
        .select({ role: modelRoles.role })
        .from(modelRoles)
        .where(eq(modelRoles.aiModelId, model.id));
      if (mapped.length) {
        throw new AdminError(
          `model ${ref.provider}/${ref.modelId} is mapped to role(s) ${mapped.map((m) => m.role).join(', ')}; map them to another model first`,
        );
      }
    }
    await tx.update(aiModels).set({ enabled }).where(eq(aiModels.id, model.id));
    await writeAudit(tx, 'model.change', actor, {
      op: enabled ? 'enable' : 'disable',
      aiModelId: model.id,
      ...ref,
    });
  });
}

/** Points `role` at an enabled model whose provider the worker can build (and that takes images, for `vision`). */
export function mapRole(db: Db, role: ModelRole, ref: ModelRef, actor: string): Promise<void> {
  return db.transaction(async (tx) => {
    // The row lock stops a concurrent disable from slipping in between this check and the mapping.
    const model = await findModel(tx, ref, true);
    assertProvider(model.provider);
    if (!model.enabled) throw new AdminError(`model ${ref.provider}/${ref.modelId} is not enabled`);
    if (role === 'vision' && !AI_PROVIDERS[model.provider].imageInput) {
      throw new AdminError(`provider ${model.provider} has no image input; it cannot serve vision`);
    }
    const [prev] = await tx
      .select({ aiModelId: modelRoles.aiModelId })
      .from(modelRoles)
      .where(eq(modelRoles.role, role));
    await tx
      .insert(modelRoles)
      .values({ role, aiModelId: model.id })
      .onConflictDoUpdate({ target: modelRoles.role, set: { aiModelId: model.id } });
    await writeAudit(tx, 'model.change', actor, {
      op: 'map_role',
      role,
      aiModelId: model.id,
      previousAiModelId: prev?.aiModelId ?? null,
      ...ref,
    });
  });
}

async function memberContext(tx: Tx, projectSlug: string, email: string) {
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.slug, projectSlug))
    .for('update'); // serialises member changes per project, so the last-admin check holds
  if (!project) throw new AdminError(`project ${projectSlug} does not exist`);
  const [u] = await tx.select({ id: user.id }).from(user).where(eq(user.email, email));
  if (!u) throw new AdminError(`user ${email} does not exist (they must sign in once first)`);
  const members = await tx
    .select({ userId: projectMembers.userId, role: projectMembers.role })
    .from(projectMembers)
    .where(eq(projectMembers.projectId, project.id));
  const current = members.find((m) => m.userId === u.id)?.role ?? null;
  const isLastAdmin = current === 'admin' && members.filter((m) => m.role === 'admin').length === 1;
  return { projectId: project.id, userId: u.id, current, isLastAdmin };
}

/** Adds a member, or changes an existing member's role. Demoting the project's last admin is refused. */
export function addMember(
  db: Db,
  input: { projectSlug: string; email: string; role: ProjectRole },
  actor: string,
): Promise<void> {
  return db.transaction(async (tx) => {
    const c = await memberContext(tx, input.projectSlug, input.email);
    if (c.isLastAdmin && input.role !== 'admin') {
      throw new AdminError(`${input.email} is the last admin of ${input.projectSlug}`);
    }
    await tx
      .insert(projectMembers)
      .values({ projectId: c.projectId, userId: c.userId, role: input.role })
      .onConflictDoUpdate({
        target: [projectMembers.projectId, projectMembers.userId],
        set: { role: input.role },
      });
    await writeAudit(
      tx,
      'member.change',
      actor,
      { op: 'add', userId: c.userId, role: input.role, previousRole: c.current },
      c.projectId,
    );
  });
}

/** Removing the project's last admin is refused. */
export function removeMember(
  db: Db,
  input: { projectSlug: string; email: string },
  actor: string,
): Promise<void> {
  return db.transaction(async (tx) => {
    const c = await memberContext(tx, input.projectSlug, input.email);
    if (!c.current) throw new AdminError(`${input.email} is not a member of ${input.projectSlug}`);
    if (c.isLastAdmin)
      throw new AdminError(`${input.email} is the last admin of ${input.projectSlug}`);
    await tx
      .delete(projectMembers)
      .where(and(eq(projectMembers.projectId, c.projectId), eq(projectMembers.userId, c.userId)));
    await writeAudit(
      tx,
      'member.change',
      actor,
      { op: 'remove', userId: c.userId, previousRole: c.current },
      c.projectId,
    );
  });
}

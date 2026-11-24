import { PROJECT_ROLES, type ProjectRole } from '@page-flow/shared';
import { and, eq, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { projectMembers, projectState, user } from './schema.js';

export class AccessDeniedError extends Error {
  constructor(message = 'Access denied') {
    super(message);
    this.name = 'AccessDeniedError';
  }
}

/** Membership role; a global admin (user.role = 'admin') counts as project admin. */
export async function getProjectRole(
  db: Db,
  projectId: string,
  userId: string,
): Promise<ProjectRole | null> {
  const [row] = await db
    .select({ memberRole: projectMembers.role, userRole: user.role })
    .from(user)
    .leftJoin(
      projectMembers,
      and(eq(projectMembers.userId, user.id), eq(projectMembers.projectId, projectId)),
    )
    .where(eq(user.id, userId));
  if (!row) return null;
  return row.userRole === 'admin' ? 'admin' : row.memberRole;
}

export async function assertProjectAccess(
  db: Db,
  { projectId, userId, minRole }: { projectId: string; userId: string; minRole: ProjectRole },
): Promise<ProjectRole> {
  const role = await getProjectRole(db, projectId, userId);
  if (!role || PROJECT_ROLES.indexOf(role) < PROJECT_ROLES.indexOf(minRole))
    throw new AccessDeniedError();
  return role;
}

/** Takes or renews the project's single-writer lease. Returns false if another writer holds a live lease. */
export async function acquireProjectLease(
  db: Db,
  { projectId, writer, ttlMs }: { projectId: string; writer: string; ttlMs: number },
): Promise<boolean> {
  const expires = sql`now() + ${ttlMs} * interval '1 millisecond'`;
  const rows = await db
    .insert(projectState)
    .values({ projectId, writer, leaseExpiresAt: expires })
    .onConflictDoUpdate({
      target: projectState.projectId,
      set: { writer, leaseExpiresAt: expires },
      setWhere: sql`${projectState.writer} is null or ${projectState.writer} = ${writer} or ${projectState.leaseExpiresAt} is null or ${projectState.leaseExpiresAt} < now()`,
    })
    .returning({ projectId: projectState.projectId });
  return rows.length > 0;
}

export async function releaseProjectLease(
  db: Db,
  { projectId, writer }: { projectId: string; writer: string },
): Promise<void> {
  await db
    .update(projectState)
    .set({ writer: null, leaseExpiresAt: null })
    .where(and(eq(projectState.projectId, projectId), eq(projectState.writer, writer)));
}

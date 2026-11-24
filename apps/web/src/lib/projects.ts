import { projectMembers, projectState, projects, type Db } from '@page-flow/db';
import { SLUG_REGEX } from '@page-flow/shared';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from './db';
import { env } from './env';

export function listProjects(userId: string) {
  return getDb()
    .select({
      id: projects.id,
      slug: projects.slug,
      name: projects.name,
      role: projectMembers.role,
      createdAt: projects.createdAt,
    })
    .from(projectMembers)
    .innerJoin(projects, eq(projects.id, projectMembers.projectId))
    .where(eq(projectMembers.userId, userId))
    .orderBy(desc(projects.createdAt));
}

/** Clients cannot choose the kit version (D4): an extra `kitVersion` key is stripped. */
export const createProjectBody = z.object({
  name: z.string().trim().min(1).max(100),
  slug: z.string().regex(SLUG_REGEX),
});

/** Inserts the project, its admin member and state, pinned to `LP_KIT_VERSION`. */
export function createProject(
  db: Db,
  input: z.infer<typeof createProjectBody> & { ownerId: string },
) {
  const kitVersion = env().LP_KIT_VERSION;
  return db.transaction(async (tx) => {
    const [p] = await tx
      .insert(projects)
      .values({ name: input.name, slug: input.slug, kitVersion, ownerId: input.ownerId })
      .returning({ id: projects.id, slug: projects.slug });
    await tx
      .insert(projectMembers)
      .values({ projectId: p!.id, userId: input.ownerId, role: 'admin' });
    await tx.insert(projectState).values({ projectId: p!.id });
    return p!;
  });
}

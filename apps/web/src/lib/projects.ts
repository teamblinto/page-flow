import { projectMembers, projects } from '@page-flow/db';
import { desc, eq } from 'drizzle-orm';
import { getDb } from './db';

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

import { audit, projectMembers, projectState, projects } from '@page-flow/db';
import { JOBS, SLUG_REGEX } from '@page-flow/shared';
import { z } from 'zod';
import { HttpError, isUniqueViolation, route } from '@/lib/api';
import { getDb } from '@/lib/db';
import { listProjects } from '@/lib/projects';
import { enqueue } from '@/lib/queue';

export const GET = route({}, async ({ user }) =>
  Response.json({ projects: await listProjects(user.id) }),
);

const createBody = z.object({
  name: z.string().trim().min(1).max(100),
  slug: z.string().regex(SLUG_REGEX),
  kitVersion: z.string().min(1).max(40).default('latest'),
});

export const POST = route({ body: createBody }, async ({ user, body }) => {
  const db = getDb();
  const project = await db
    .transaction(async (tx) => {
      const [p] = await tx
        .insert(projects)
        .values({ name: body.name, slug: body.slug, kitVersion: body.kitVersion, ownerId: user.id })
        .returning({ id: projects.id, slug: projects.slug });
      await tx.insert(projectMembers).values({ projectId: p!.id, userId: user.id, role: 'admin' });
      await tx.insert(projectState).values({ projectId: p!.id });
      return p!;
    })
    .catch((err: unknown) => {
      throw isUniqueViolation(err) ? new HttpError(409, 'slug_taken') : err;
    });
  await enqueue(JOBS.repoCreate, { projectId: project.id });
  await audit(db, {
    actorId: user.id,
    action: 'project.create',
    projectId: project.id,
    data: { slug: project.slug },
  });
  return Response.json(project, { status: 201 });
});

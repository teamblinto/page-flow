import { audit } from '@page-flow/db';
import { JOBS } from '@page-flow/shared';
import { HttpError, isUniqueViolation, route } from '@/lib/api';
import { getDb } from '@/lib/db';
import { createProject, createProjectBody, listProjects } from '@/lib/projects';
import { enqueue } from '@/lib/queue';

export const GET = route({}, async ({ user }) =>
  Response.json({ projects: await listProjects(user.id) }),
);

export const POST = route({ body: createProjectBody }, async ({ user, body }) => {
  const db = getDb();
  const project = await createProject(db, { ...body, ownerId: user.id }).catch((err: unknown) => {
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

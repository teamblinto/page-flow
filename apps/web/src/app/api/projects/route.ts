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
  // The project is committed and runs never wait on its repo, so a failed enqueue must not fail creation.
  // shortcut: nothing re-enqueues repo-create yet, so such a project has no repo until it is queued by hand.
  await enqueue(JOBS.repoCreate, { projectId: project.id }).catch((err: unknown) =>
    console.error('repo-create enqueue failed', { projectId: project.id, err }),
  );
  await audit(db, {
    actorId: user.id,
    action: 'project.create',
    projectId: project.id,
    data: { slug: project.slug },
  });
  return Response.json(project, { status: 201 });
});

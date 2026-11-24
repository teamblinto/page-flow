import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { eq } from 'drizzle-orm';
import { AccessDeniedError, assertProjectAccess, projects } from '@page-flow/db';
import { RUN_KINDS } from '@page-flow/shared';
import { getSession } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { Workspace } from './workspace';

export default async function ProjectPage({ params }: PageProps<'/projects/[id]'>) {
  const { id } = await params;
  const session = await getSession(await headers());
  if (!session) redirect(`/sign-in?next=/projects/${encodeURIComponent(id)}`);
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();

  const db = getDb();
  try {
    await assertProjectAccess(db, { projectId: id, userId: session.user.id, minRole: 'viewer' });
  } catch (err) {
    if (err instanceof AccessDeniedError) notFound();
    throw err;
  }
  const [project] = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(eq(projects.id, id));
  if (!project) notFound();

  return <Workspace projectId={project.id} projectName={project.name} runKinds={[...RUN_KINDS]} />;
}

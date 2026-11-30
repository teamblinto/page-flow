import Link from 'next/link';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { eq } from 'drizzle-orm';
import { AccessDeniedError, assertProjectAccess, projects } from '@page-flow/db';
import { Wordmark } from '@/components/wordmark';
import { getSession } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { BriefPanel } from '../brief-panel';

export const metadata = { title: 'Set up project' };

export default async function SetupPage({ params }: PageProps<'/projects/[id]/setup'>) {
  const { id } = await params;
  const session = await getSession(await headers());
  if (!session) redirect(`/sign-in?next=/projects/${encodeURIComponent(id)}/setup`);
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();

  const db = getDb();
  let role;
  try {
    role = await assertProjectAccess(db, {
      projectId: id,
      userId: session.user.id,
      minRole: 'viewer',
    });
  } catch (err) {
    if (err instanceof AccessDeniedError) notFound();
    throw err;
  }
  // Viewers cannot edit the brief, so guided setup is not for them.
  if (role === 'viewer') redirect(`/projects/${id}`);

  const [project] = await db
    .select({ name: projects.name })
    .from(projects)
    .where(eq(projects.id, id));
  if (!project) notFound();

  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex h-14 items-center gap-3 border-b px-4 sm:px-6">
        <Link
          href="/projects"
          className="focus-visible:ring-ring/50 rounded-md outline-none focus-visible:ring-[3px]"
        >
          <Wordmark />
        </Link>
        <span aria-hidden className="text-border">
          /
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{project.name}</span>
        <Link
          href={`/projects/${id}`}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 shrink-0 rounded-md px-2 py-1.5 text-sm transition-colors duration-150 outline-none focus-visible:ring-[3px]"
        >
          Skip to workspace
        </Link>
      </header>
      <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-8 sm:py-12">
        <BriefPanel projectId={id} mode="setup" defaultBusinessName={project.name} />
      </main>
    </div>
  );
}

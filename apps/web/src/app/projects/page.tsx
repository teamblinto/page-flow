import Link from 'next/link';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { getSession } from '@/lib/auth';
import { listProjects } from '@/lib/projects';
import { CreateProjectForm } from './create-project-form';

export default async function ProjectsPage() {
  const session = await getSession(await headers());
  if (!session) redirect('/sign-in?next=/projects');
  const projects = await listProjects(session.user.id);

  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 p-6">
      <h1 className="text-2xl font-semibold">Projects</h1>
      <Card>
        <CardHeader>
          <CardTitle>New project</CardTitle>
          <CardDescription>
            The slug becomes the preview address and cannot change later.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <CreateProjectForm />
        </CardContent>
      </Card>
      {projects.length === 0 ? (
        <p className="text-muted-foreground text-sm">No projects yet.</p>
      ) : (
        <ul className="divide-y rounded-xl border">
          {projects.map((p) => (
            <li key={p.id}>
              <Link
                href={`/projects/${p.id}`}
                className="hover:bg-accent flex items-center justify-between px-4 py-3"
              >
                <span className="font-medium">{p.name}</span>
                <span className="text-muted-foreground text-sm">
                  {p.slug} · {p.role}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

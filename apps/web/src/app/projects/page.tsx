import { ArrowUp, KeyRound } from 'lucide-react';
import Link from 'next/link';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Wordmark } from '@/components/wordmark';
import { getSession } from '@/lib/auth';
import { listProjects } from '@/lib/projects';

export default async function ProjectsPage() {
  const session = await getSession(await headers());
  if (!session) redirect('/sign-in?next=/projects');
  const projects = await listProjects(session.user.id);
  const { name, email } = session.user;

  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex h-14 items-center justify-between px-4 sm:px-6">
        <Link
          href="/projects"
          className="focus-visible:ring-ring/50 rounded-md outline-none focus-visible:ring-[3px]"
        >
          <Wordmark />
        </Link>
        <span className="flex items-center gap-2">
          <Link
            href="/settings/api-keys"
            className="text-muted-foreground hover:text-foreground hover:bg-accent focus-visible:ring-ring/50 flex h-8 items-center gap-1.5 rounded-md px-2 text-sm outline-none focus-visible:ring-[3px]"
          >
            <KeyRound className="size-4" aria-hidden />
            API keys
          </Link>
          <span
            role="img"
            title={email}
            aria-label={`Signed in as ${name || email}`}
            className="bg-secondary text-secondary-foreground flex size-8 items-center justify-center rounded-full text-xs font-semibold uppercase"
          >
            {(name || email).charAt(0)}
          </span>
        </span>
      </header>

      <main className="flex flex-1 flex-col">
        <section className="relative isolate px-4 pt-20 pb-16 sm:pt-28">
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 -z-10 mx-auto h-80 max-w-3xl rounded-full bg-[radial-gradient(closest-side,color-mix(in_oklch,var(--brand)_18%,transparent),transparent)] blur-2xl"
          />
          <div className="animate-enter mx-auto flex max-w-xl flex-col items-center gap-8 text-center">
            <h1 className="text-3xl font-semibold tracking-tight text-balance sm:text-4xl">
              What are we building today?
            </h1>
            <NewProjectEntry />
          </div>
        </section>

        <section className="mx-auto w-full max-w-5xl px-4 pb-20 sm:px-6">
          <h2 className="mb-4 text-base font-semibold">Your projects</h2>
          {projects.length === 0 ? (
            <div className="text-muted-foreground rounded-2xl border border-dashed px-6 py-12 text-center text-sm">
              No projects yet. Name your first one above to get started.
            </div>
          ) : (
            <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {projects.map((p, i) => (
                <li
                  key={p.id}
                  className="animate-enter"
                  style={{ animationDelay: `${Math.min(i, 8) * 40}ms` }}
                >
                  <Link
                    href={`/projects/${p.id}`}
                    className="bg-card hover:border-foreground/20 focus-visible:ring-ring/50 flex h-full flex-col gap-3 rounded-2xl border p-5 shadow-[0_1px_2px_rgb(0_0_0/0.04)] transition-[border-color,box-shadow,transform] duration-200 outline-none hover:-translate-y-0.5 hover:shadow-md focus-visible:ring-[3px]"
                  >
                    <span className="truncate font-medium">{p.name}</span>
                    <span className="mt-auto flex items-center justify-between gap-3">
                      <span className="text-muted-foreground truncate font-mono text-xs">
                        {p.slug}
                      </span>
                      <span className="bg-secondary text-secondary-foreground shrink-0 rounded-full px-2 py-0.5 text-xs capitalize">
                        {p.role}
                      </span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      </main>
    </div>
  );
}

/** Plain GET form: carries the typed name to the guided flow, works without JS. */
function NewProjectEntry() {
  return (
    <form
      action="/projects/new"
      className="bg-card focus-within:border-ring focus-within:ring-ring/50 flex w-full items-center gap-2 rounded-2xl border p-2 pl-5 shadow-sm transition-[border-color,box-shadow] duration-150 focus-within:ring-[3px]"
    >
      <input
        name="name"
        maxLength={100}
        aria-label="New project name"
        placeholder="Name a new project…"
        className="placeholder:text-muted-foreground h-11 min-w-0 flex-1 bg-transparent text-base outline-none"
      />
      <Button type="submit" className="h-11 rounded-xl px-4">
        New project
        <ArrowUp className="rotate-45" aria-hidden />
      </Button>
    </form>
  );
}

import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { Wordmark } from '@/components/wordmark';
import { getSession } from '@/lib/auth';
import { env } from '@/lib/env';
import { NewProjectFlow } from './new-project-flow';

export default async function NewProjectPage({ searchParams }: PageProps<'/projects/new'>) {
  const session = await getSession(await headers());
  if (!session) redirect('/sign-in?next=/projects/new');
  const { name } = await searchParams;

  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex h-14 items-center justify-between px-4 sm:px-6">
        <Link
          href="/projects"
          className="focus-visible:ring-ring/50 rounded-md outline-none focus-visible:ring-[3px]"
        >
          <Wordmark />
        </Link>
        <Link
          href="/projects"
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-sm transition-colors duration-150 outline-none focus-visible:ring-[3px]"
        >
          <ArrowLeft className="size-4" aria-hidden />
          All projects
        </Link>
      </header>
      <main className="flex flex-1 justify-center px-4 pt-16 pb-20 sm:pt-24">
        <NewProjectFlow
          initialName={typeof name === 'string' ? name.slice(0, 100) : ''}
          previewDomain={`preview.${env().ROOT_DOMAIN}`}
        />
      </main>
    </div>
  );
}

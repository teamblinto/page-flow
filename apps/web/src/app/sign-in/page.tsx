import { Wordmark } from '@/components/wordmark';
import { safeNextPath } from '@/lib/safe-next';
import { GoogleButton } from './google-button';

export default async function SignInPage({ searchParams }: PageProps<'/sign-in'>) {
  const { next } = await searchParams;
  const callbackURL = safeNextPath(next);
  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <div className="bg-card animate-enter flex w-full max-w-sm flex-col items-center gap-6 rounded-2xl border px-6 py-10 text-center shadow-[0_1px_2px_rgb(0_0_0/0.04)]">
        <Wordmark className="text-lg" />
        <div className="flex flex-col gap-1.5">
          <h1 className="text-2xl font-semibold tracking-tight">Welcome back</h1>
          <p className="text-muted-foreground text-sm">Sign in with your company Google account.</p>
        </div>
        <GoogleButton callbackURL={callbackURL} />
      </div>
    </main>
  );
}

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { safeNextPath } from '@/lib/safe-next';
import { GoogleButton } from './google-button';

export default async function SignInPage({ searchParams }: PageProps<'/sign-in'>) {
  const { next } = await searchParams;
  const callbackURL = safeNextPath(next);
  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>Sign in to Page Flow</CardTitle>
          <CardDescription>Use your company Google account.</CardDescription>
        </CardHeader>
        <CardContent>
          <GoogleButton callbackURL={callbackURL} />
        </CardContent>
      </Card>
    </main>
  );
}

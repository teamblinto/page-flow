import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getProviderKeyInfo } from '@page-flow/db';
import { FIGMA_TOKEN_PROVIDER } from '@page-flow/shared';
import { getSession } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { ApiKeysPanel, FigmaTokenPanel } from './api-keys-panel';
import { PROVIDER_LABELS, type Provider } from './api-keys';

export const metadata = { title: 'API keys' };

export default async function ApiKeysPage() {
  const session = await getSession(await headers());
  if (!session) redirect('/sign-in?next=/settings/api-keys');
  const providers = Object.keys(PROVIDER_LABELS) as Provider[];
  // Only the masked view ({ provider, last4, updatedAt }) is read; ciphertext never reaches the page.
  const [figma, ...saved] = await Promise.all(
    [FIGMA_TOKEN_PROVIDER, ...providers].map((p) =>
      getProviderKeyInfo(getDb(), session.user.id, p),
    ),
  );

  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex h-14 items-center px-4 sm:px-6">
        <Link
          href="/projects"
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 flex items-center gap-1.5 rounded-md text-sm outline-none focus-visible:ring-[3px]"
        >
          <ArrowLeft className="size-4" aria-hidden />
          Projects
        </Link>
      </header>
      <main className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-4 pt-8 pb-20 sm:px-6">
        <div className="flex flex-col gap-1">
          <p className="text-muted-foreground text-sm">Settings</p>
          <h1 className="text-2xl font-semibold tracking-tight">API keys</h1>
          <p className="text-muted-foreground text-sm">
            Runs you start use your own key for that provider. Without one, they use the team’s
            server key if an admin has set it. Keys are checked with the provider, stored encrypted,
            and never shown again after saving.
          </p>
        </div>
        <ApiKeysPanel
          rows={providers.map((provider, i) => ({
            provider,
            label: PROVIDER_LABELS[provider],
            saved: saved[i] ?? null,
          }))}
        />
        <section aria-labelledby="figma-heading" className="flex flex-col gap-3 pt-4">
          <div className="flex flex-col gap-1">
            <h2 id="figma-heading" className="text-lg font-semibold tracking-tight">
              Figma
            </h2>
            <p className="text-muted-foreground text-sm">
              Imports from Figma read the design with your own personal access token. It is checked
              with Figma, stored encrypted, and never shown again after saving. Give the token these
              read-only scopes:
            </p>
            <ul className="text-muted-foreground list-disc pl-5 text-sm">
              <li>
                Required: <code>file_content:read</code> and <code>current_user:read</code>
              </li>
              <li>
                Optional: <code>library_content:read</code> (styles) and{' '}
                <code>file_variables:read</code> (variables)
              </li>
            </ul>
          </div>
          <FigmaTokenPanel saved={figma ?? null} />
        </section>
      </main>
    </div>
  );
}

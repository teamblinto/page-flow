'use client';

import { SLUG_REGEX } from '@page-flow/shared';
import { ArrowLeft, ArrowRight, Loader2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { slugify } from '../slugify';

const STEPS = ['Name', 'Address'] as const;

export function NewProjectFlow({
  initialName,
  previewDomain,
}: {
  initialName: string;
  previewDomain: string;
}) {
  const router = useRouter();
  const [step, setStep] = useState<0 | 1>(0);
  const [name, setName] = useState(initialName);
  const [slug, setSlug] = useState('');
  // Once the user edits the address it stops following the name.
  const [slugEdited, setSlugEdited] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  function next(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return setError('Give your project a name.');
    setError(null);
    if (!slugEdited) setSlug(slugify(name));
    setStep(1);
  }

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (!SLUG_REGEX.test(slug)) {
      return setError('Use lowercase letters, digits and single hyphens (max 40).');
    }
    setPending(true);
    setError(null);
    const res = await fetch('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: name.trim(), slug }),
    });
    if (res.ok) {
      const { id } = (await res.json()) as { id: string };
      router.push(`/projects/${id}/setup`);
      return;
    }
    const { error } = (await res.json().catch(() => ({ error: 'request_failed' }))) as {
      error: string;
    };
    setError(
      error === 'slug_taken'
        ? 'That address is taken — try another.'
        : error === 'invalid_request'
          ? 'Check the name and address.'
          : 'Something went wrong. Please try again.',
    );
    setPending(false);
  }

  function back() {
    setError(null);
    setStep(0);
  }

  return (
    <div className="flex w-full max-w-xl flex-col gap-8">
      <nav aria-label="Progress" className="flex items-center gap-4 text-sm">
        <span className="text-muted-foreground">
          Step {step + 1} of {STEPS.length}
        </span>
        <ol className="flex items-center gap-3">
          {STEPS.map((label, i) => (
            <li key={label}>
              <button
                type="button"
                disabled={i > step || pending}
                onClick={back}
                aria-current={i === step ? 'step' : undefined}
                className={cn(
                  'focus-visible:ring-ring/50 flex h-8 items-center gap-2 rounded-md px-1 outline-none focus-visible:ring-[3px] disabled:cursor-default',
                  i === step ? 'text-foreground font-medium' : 'text-muted-foreground',
                  i < step && 'hover:text-foreground cursor-pointer',
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    'size-2 rounded-full transition-colors duration-200',
                    i === step ? 'bg-brand' : i < step ? 'bg-foreground/40' : 'bg-border',
                  )}
                />
                {label}
              </button>
            </li>
          ))}
        </ol>
      </nav>

      {step === 0 ? (
        <form key="name" onSubmit={next} noValidate className="animate-enter flex flex-col gap-6">
          <div className="flex flex-col gap-2">
            <label htmlFor="project-name" className="text-2xl font-semibold tracking-tight">
              Name your project
            </label>
            <p className="text-muted-foreground text-sm">
              Usually the brand or campaign the page is for.
            </p>
          </div>
          <Input
            id="project-name"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={100}
            placeholder="Acme spring sale"
            aria-invalid={!!error || undefined}
            aria-describedby={error ? 'flow-error' : undefined}
            className="h-14 rounded-xl px-4 text-lg md:text-lg"
          />
          {error && (
            <p id="flow-error" role="alert" className="text-destructive -mt-3 text-sm">
              {error}
            </p>
          )}
          <div className="flex justify-end">
            <Button type="submit" size="lg">
              Continue
              <ArrowRight aria-hidden />
            </Button>
          </div>
        </form>
      ) : (
        <form key="slug" onSubmit={create} noValidate className="animate-enter flex flex-col gap-6">
          <div className="flex flex-col gap-2">
            <label htmlFor="project-slug" className="text-2xl font-semibold tracking-tight">
              Choose its address
            </label>
            <p className="text-muted-foreground text-sm">
              The preview of <span className="text-foreground font-medium">{name.trim()}</span>{' '}
              lives here. It cannot change later.
            </p>
          </div>
          <div className="flex flex-col gap-2">
            <Input
              id="project-slug"
              autoFocus
              value={slug}
              onChange={(e) => {
                setSlug(e.target.value.toLowerCase());
                setSlugEdited(true);
              }}
              maxLength={40}
              spellCheck={false}
              autoComplete="off"
              aria-invalid={!!error || undefined}
              aria-describedby={error ? 'flow-error slug-preview' : 'slug-preview'}
              className="h-14 rounded-xl px-4 font-mono text-lg md:text-lg"
            />
            <p id="slug-preview" className="text-muted-foreground truncate font-mono text-sm">
              <span className="text-foreground">{slug || 'your-address'}</span>.{previewDomain}
            </p>
          </div>
          {error && (
            <p id="flow-error" role="alert" className="text-destructive -mt-3 text-sm">
              {error}
            </p>
          )}
          <div className="flex items-center justify-between gap-3">
            <Button type="button" variant="ghost" onClick={back} disabled={pending}>
              <ArrowLeft aria-hidden />
              Back
            </Button>
            <Button type="submit" size="lg" disabled={pending}>
              {pending ? (
                <>
                  <Loader2 className="animate-spin" aria-hidden />
                  Creating…
                </>
              ) : (
                <>
                  Create project
                  <ArrowRight aria-hidden />
                </>
              )}
            </Button>
          </div>
        </form>
      )}

      <p className="text-muted-foreground border-t pt-6 text-sm">
        Next up: a short guided brief about the page you want to build.
      </p>
    </div>
  );
}

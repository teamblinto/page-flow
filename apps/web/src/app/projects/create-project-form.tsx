'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export function CreateProjectForm() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setPending(true);
    setError(null);
    const res = await fetch('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: form.get('name'), slug: form.get('slug') }),
    });
    if (res.ok) {
      const { id } = (await res.json()) as { id: string };
      router.push(`/projects/${id}`);
      return;
    }
    const { error } = (await res.json().catch(() => ({ error: 'request_failed' }))) as {
      error: string;
    };
    setError(
      error === 'slug_taken'
        ? 'That slug is taken.'
        : error === 'invalid_request'
          ? 'Check the name and slug.'
          : 'Something went wrong.',
    );
    setPending(false);
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-3 sm:flex-row">
      <Input name="name" placeholder="Name" required maxLength={100} aria-label="Project name" />
      <Input
        name="slug"
        placeholder="slug"
        required
        maxLength={40}
        pattern="[a-z0-9]+(-[a-z0-9]+)*"
        title="Lowercase letters, digits and single hyphens"
        aria-label="Project slug"
      />
      <Button type="submit" disabled={pending}>
        Create
      </Button>
      {error && (
        <p role="alert" className="text-destructive text-sm sm:self-center">
          {error}
        </p>
      )}
    </form>
  );
}

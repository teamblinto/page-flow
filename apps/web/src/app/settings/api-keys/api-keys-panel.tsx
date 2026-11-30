'use client';

import { useState } from 'react';
import { KeyRound } from 'lucide-react';
import type { ProviderKeyInfo } from '@page-flow/shared';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { errorMessage, keyRequest, maskedKey, type Provider } from './api-keys';

type Row = { provider: Provider; label: string; saved: ProviderKeyInfo | null };

export function ApiKeysPanel({ rows }: { rows: Row[] }) {
  return (
    <div className="flex flex-col gap-4">
      {rows.map((r) => (
        <ProviderRow key={r.provider} {...r} />
      ))}
    </div>
  );
}

function ProviderRow({ provider, label, saved: initial }: Row) {
  const [saved, setSaved] = useState(initial);
  const [editing, setEditing] = useState(false);
  // The typed key lives only in this input's state and is cleared as soon as the request ends.
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inputId = `key-${provider}`;
  const showForm = !saved || editing;

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (err) {
      setError(errorMessage((err as Error).message));
    } finally {
      setDraft('');
      setBusy(false);
    }
  }

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    const apiKey = draft;
    return run(async () => {
      const info = await keyRequest('PUT', provider, { apiKey });
      setSaved(info);
      setEditing(false);
      setNotice('Key checked and saved.');
    });
  };

  const remove = () =>
    window.confirm(`Remove your ${label} key? Your runs will use the team’s server key, if any.`) &&
    run(async () => {
      await keyRequest('DELETE', provider).catch((err: Error) => {
        // Already gone (another tab): show the row as empty anyway.
        if (err.message !== 'not_found') throw err;
      });
      setSaved(null);
      setEditing(false);
      setNotice('Key removed.');
    });

  return (
    <Card className="gap-4">
      <CardHeader className="grid-cols-[auto_1fr] items-center gap-x-3">
        <span className="bg-muted text-muted-foreground row-span-2 flex size-9 items-center justify-center rounded-lg">
          <KeyRound className="size-4" aria-hidden />
        </span>
        <CardTitle>{label}</CardTitle>
        <CardDescription>
          {saved ? (
            <>
              <span
                className="text-foreground font-mono"
                aria-label={`Key ending in ${saved.last4}`}
              >
                {maskedKey(saved.last4)}
              </span>{' '}
              · updated {new Date(saved.updatedAt).toLocaleDateString()}
            </>
          ) : (
            'No key saved. Runs use the server key.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {showForm ? (
          <form onSubmit={(e) => void save(e)} className="flex flex-wrap gap-2">
            <label htmlFor={inputId} className="sr-only">
              {label} API key
            </label>
            <Input
              id={inputId}
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={`Paste your ${label} API key`}
              maxLength={512}
              aria-invalid={error ? true : undefined}
              className="min-w-48 flex-1 font-mono"
            />
            <Button type="submit" disabled={busy || !draft.trim()}>
              {busy ? 'Checking…' : 'Save'}
            </Button>
            {saved && (
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setEditing(false);
                  setDraft('');
                  setError(null);
                }}
              >
                Cancel
              </Button>
            )}
          </form>
        ) : (
          <div className="flex gap-2">
            <Button variant="outline" disabled={busy} onClick={() => setEditing(true)}>
              Replace
            </Button>
            <Button variant="ghost" disabled={busy} onClick={() => void remove()}>
              Remove
            </Button>
          </div>
        )}
        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        {notice && !error && (
          <p role="status" className="text-muted-foreground text-sm">
            {notice}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

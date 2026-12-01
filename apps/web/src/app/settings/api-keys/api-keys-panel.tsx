'use client';

import { useState } from 'react';
import { Frame, KeyRound } from 'lucide-react';
import type { ProviderKeyInfo } from '@page-flow/shared';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { errorMessage, type KeyKind, keyRequest, maskedKey, type Provider } from './api-keys';

type Row = { provider: Provider; label: string; saved: ProviderKeyInfo | null };

export function ApiKeysPanel({ rows }: { rows: Row[] }) {
  return (
    <div className="flex flex-col gap-4">
      {rows.map((r) => (
        <KeyRow
          key={r.provider}
          kind={r.provider}
          label={r.label}
          saved={r.saved}
          copy={{
            savedPrefix: null,
            empty: 'No key saved. Runs use the server key.',
            placeholder: `Paste your ${r.label} API key`,
            inputLabel: `${r.label} API key`,
            confirmRemove: `Remove your ${r.label} key? Your runs will use the team’s server key, if any.`,
          }}
        />
      ))}
    </div>
  );
}

/** D29a: the Figma personal access token, saved and checked like a provider key. */
export function FigmaTokenPanel({ saved }: { saved: ProviderKeyInfo | null }) {
  return (
    <KeyRow
      kind="figma"
      label="Figma"
      saved={saved}
      icon={Frame}
      copy={{
        savedPrefix: 'Connected · ',
        empty: 'Not connected. Imports from Figma need your token.',
        placeholder: 'Paste your Figma personal access token',
        inputLabel: 'Figma personal access token',
        confirmRemove: 'Remove your Figma token? You will not be able to import from Figma.',
      }}
    />
  );
}

type Copy = {
  savedPrefix: string | null;
  empty: string;
  placeholder: string;
  inputLabel: string;
  confirmRemove: string;
};

function KeyRow({
  kind,
  label,
  saved: initial,
  copy,
  icon: Icon = KeyRound,
}: {
  kind: KeyKind;
  label: string;
  saved: ProviderKeyInfo | null;
  copy: Copy;
  icon?: typeof KeyRound;
}) {
  const [saved, setSaved] = useState(initial);
  const [editing, setEditing] = useState(false);
  // The typed key lives only in this input's state and is cleared as soon as the request ends.
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inputId = `key-${kind}`;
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
      const info = await keyRequest('PUT', kind, { apiKey });
      setSaved(info);
      setEditing(false);
      setNotice('Key checked and saved.');
    });
  };

  const remove = () =>
    window.confirm(copy.confirmRemove) &&
    run(async () => {
      await keyRequest('DELETE', kind).catch((err: Error) => {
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
          <Icon className="size-4" aria-hidden />
        </span>
        <CardTitle>{label}</CardTitle>
        <CardDescription>
          {saved ? (
            <>
              {copy.savedPrefix}
              <span
                className="text-foreground font-mono"
                aria-label={`Key ending in ${saved.last4}`}
              >
                {maskedKey(saved.last4)}
              </span>{' '}
              · updated {new Date(saved.updatedAt).toLocaleDateString()}
            </>
          ) : (
            copy.empty
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {showForm ? (
          <form onSubmit={(e) => void save(e)} className="flex flex-wrap gap-2">
            <label htmlFor={inputId} className="sr-only">
              {copy.inputLabel}
            </label>
            <Input
              id={inputId}
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={copy.placeholder}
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

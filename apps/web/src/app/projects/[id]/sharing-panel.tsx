'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { EXPIRY_OPTIONS, errorMessage, previewUrl, send } from './history-sharing';

export type ShareLink = { id: string; label: string | null; expiresAt: string };

export function SharingPanel({
  projectId,
  slug,
  rootDomain,
  previewPublic,
  links: initialLinks,
}: {
  projectId: string;
  slug: string;
  rootDomain: string;
  previewPublic: boolean;
  links: ShareLink[];
}) {
  const base = `/api/projects/${projectId}`;
  const [isPublic, setIsPublic] = useState(previewPublic);
  const [links, setLinks] = useState(initialLinks);
  const [label, setLabel] = useState('');
  const [days, setDays] = useState<number>(7);
  // Shown once, held only in memory, cleared on the next action.
  const [created, setCreated] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setCreated(null);
    try {
      await action();
    } catch (err) {
      setError(errorMessage((err as Error).message));
    } finally {
      setBusy(false);
    }
  }

  const toggle = () =>
    run(async () => {
      const r = await send<{ previewPublic: boolean }>('PATCH', `${base}/preview`, {
        public: !isPublic,
      });
      setIsPublic(r.previewPublic);
    });

  const create = (e: React.FormEvent) => {
    e.preventDefault();
    return run(async () => {
      const r = await send<{ id: string; url: string; expiresAt: string }>(
        'POST',
        `${base}/share-links`,
        { label: label.trim() || undefined, expiresInDays: days },
      );
      setLinks((prev) => [
        { id: r.id, label: label.trim() || null, expiresAt: r.expiresAt },
        ...prev,
      ]);
      setLabel('');
      setCreated(r.url);
    });
  };

  const revoke = (id: string) =>
    window.confirm('Revoke this share link? Anyone using it loses access.') &&
    run(async () => {
      await send('DELETE', `${base}/share-links`, { id });
      setLinks((prev) => prev.filter((l) => l.id !== id));
    });

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 text-sm">
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}

      <section className="space-y-2" aria-labelledby="visibility-heading">
        <h2 id="visibility-heading" className="font-semibold">
          Visibility
        </h2>
        <p className="text-muted-foreground">
          {isPublic
            ? 'Anyone with the preview address can open it.'
            : 'Only project members and share-link holders can open the preview.'}{' '}
          <a
            className="underline"
            href={previewUrl(slug, rootDomain)}
            target="_blank"
            rel="noreferrer"
          >
            {previewUrl(slug, rootDomain)}
          </a>
        </p>
        <Button
          variant="outline"
          size="sm"
          role="switch"
          aria-checked={isPublic}
          aria-label="Public preview"
          disabled={busy}
          onClick={() => void toggle()}
        >
          {isPublic ? 'Make private' : 'Make public'}
        </Button>
      </section>

      <section className="space-y-2" aria-labelledby="share-heading">
        <h2 id="share-heading" className="font-semibold">
          Share links
        </h2>
        <form onSubmit={(e) => void create(e)} className="flex flex-wrap gap-2">
          <Input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Label (optional)"
            aria-label="Share link label"
            maxLength={100}
            className="min-w-40 flex-1"
          />
          <select
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
            aria-label="Share link expiry"
            className="border-input rounded-md border bg-transparent px-2 text-sm"
          >
            {EXPIRY_OPTIONS.map((o) => (
              <option key={o.days} value={o.days}>
                {o.label}
              </option>
            ))}
          </select>
          <Button type="submit" size="sm" disabled={busy}>
            Create link
          </Button>
        </form>

        {created && (
          <div role="status" className="space-y-1 rounded-md border p-3">
            <p className="font-medium">Copy this link now. It will not be shown again.</p>
            <Input
              readOnly
              value={created}
              aria-label="New share link"
              onFocus={(e) => e.target.select()}
            />
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void navigator.clipboard?.writeText(created)}
            >
              Copy
            </Button>
          </div>
        )}

        {links.length === 0 ? (
          <p className="text-muted-foreground">No active share links.</p>
        ) : (
          <ul className="space-y-2">
            {links.map((l) => (
              <li key={l.id} className="flex items-center gap-2 rounded-md border p-3">
                <span className="mr-auto">
                  {l.label || 'Untitled link'}
                  <span className="text-muted-foreground block text-xs">
                    Expires {new Date(l.expiresAt).toLocaleString()}
                  </span>
                </span>
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={busy}
                  aria-label={`Revoke share link ${l.label || l.id}`}
                  onClick={() => void revoke(l.id)}
                >
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

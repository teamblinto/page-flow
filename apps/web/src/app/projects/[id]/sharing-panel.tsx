'use client';

import { useState } from 'react';
import { Check, Copy, ExternalLink, Globe, Link2, Lock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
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
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setCreated(null);
    setCopied(false);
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
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4 text-sm">
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}

      <section className="flex flex-col gap-3" aria-labelledby="visibility-heading">
        <div>
          <h2 id="visibility-heading" className="text-base font-semibold">
            Visibility
          </h2>
          <p className="text-muted-foreground">Who can open the preview address.</p>
        </div>
        <div className="bg-card flex flex-col gap-3 rounded-xl border p-4 shadow-xs">
          <div className="flex items-center gap-3">
            <span className="bg-muted text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-lg">
              {isPublic ? <Globe className="size-4" /> : <Lock className="size-4" />}
            </span>
            <div className="mr-auto">
              <p className="font-medium">{isPublic ? 'Public preview' : 'Private preview'}</p>
              <p className="text-muted-foreground text-xs">
                {isPublic
                  ? 'Anyone with the preview address can open it.'
                  : 'Only project members and share-link holders can open the preview.'}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={isPublic}
              aria-label="Public preview"
              disabled={busy}
              onClick={() => void toggle()}
              className={cn(
                'focus-visible:ring-ring/50 relative h-6 w-10 shrink-0 cursor-pointer rounded-full transition-colors outline-none focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50',
                isPublic ? 'bg-primary' : 'bg-input',
              )}
            >
              <span
                aria-hidden
                className={cn(
                  'bg-card absolute top-0.5 left-0.5 size-5 rounded-full shadow-sm transition-transform duration-200',
                  isPublic && 'translate-x-4',
                )}
              />
            </button>
          </div>
          <a
            className="bg-muted text-muted-foreground hover:text-foreground flex h-8 items-center gap-1.5 truncate rounded-full px-3 text-xs transition-colors"
            href={previewUrl(slug, rootDomain)}
            target="_blank"
            rel="noreferrer"
          >
            <ExternalLink className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{previewUrl(slug, rootDomain)}</span>
          </a>
        </div>
      </section>

      <section className="flex flex-col gap-3" aria-labelledby="share-heading">
        <div>
          <h2 id="share-heading" className="text-base font-semibold">
            Share links
          </h2>
          <p className="text-muted-foreground">Expiring links for people outside the project.</p>
        </div>
        <form
          onSubmit={(e) => void create(e)}
          className="bg-card flex flex-wrap gap-2 rounded-xl border p-3 shadow-xs"
        >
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
            className="border-input bg-card focus-visible:ring-ring/50 h-9 cursor-pointer rounded-lg border px-2 text-sm outline-none focus-visible:ring-[3px]"
          >
            {EXPIRY_OPTIONS.map((o) => (
              <option key={o.days} value={o.days}>
                {o.label}
              </option>
            ))}
          </select>
          <Button type="submit" disabled={busy}>
            <Link2 />
            Create link
          </Button>
        </form>

        {created && (
          <div
            role="status"
            className="border-success/40 bg-success/5 animate-enter flex flex-col gap-2 rounded-xl border p-3"
          >
            <p className="font-medium">Copy this link now. It will not be shown again.</p>
            <div className="flex gap-2">
              <Input
                readOnly
                value={created}
                aria-label="New share link"
                onFocus={(e) => e.target.select()}
              />
              <Button
                variant="outline"
                onClick={() => {
                  void navigator.clipboard?.writeText(created);
                  setCopied(true);
                }}
              >
                {copied ? <Check /> : <Copy />}
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </div>
          </div>
        )}

        {links.length === 0 ? (
          <p className="text-muted-foreground rounded-xl border border-dashed px-4 py-6 text-center">
            No active share links.
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {links.map((l) => (
              <li
                key={l.id}
                className="bg-card animate-enter flex items-center gap-3 rounded-xl border p-3 shadow-xs"
              >
                <span className="mr-auto min-w-0">
                  <span className="block truncate font-medium">{l.label || 'Untitled link'}</span>
                  <span className="text-muted-foreground block text-xs">
                    Expires {new Date(l.expiresAt).toLocaleString()}
                  </span>
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  aria-label={`Revoke share link ${l.label || l.id}`}
                  onClick={() => void revoke(l.id)}
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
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

'use client';

import { useCallback, useEffect, useState } from 'react';
import { CircleCheck, ExternalLink, History, Loader2, RefreshCw, RotateCcw } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { errorMessage, send, versionPreviewUrl } from './history-sharing';

type Version = {
  id: string;
  number: number;
  source: string;
  summary: string | null;
  createdAt: string;
};

export function HistoryPanel({
  projectId,
  slug,
  rootDomain,
  canRestore,
  active,
}: {
  projectId: string;
  slug: string;
  rootDomain: string;
  canRestore: boolean;
  /** The pane stays mounted, so reload each time it is shown: runs add versions meanwhile. */
  active: boolean;
}) {
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(
    () =>
      send<{ versions: Version[] }>('GET', `/api/projects/${projectId}/versions`)
        .then((data) => setVersions(data.versions))
        .catch((err: Error) => setError(errorMessage(err.message))),
    [projectId],
  );

  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  async function restore(n: number) {
    if (!window.confirm(`Restore version ${n}? This saves it as a new version.`)) return;
    setBusy(n);
    setError(null);
    setNotice(null);
    try {
      const { version } = await send<{ version: { number: number } }>(
        'POST',
        `/api/projects/${projectId}/versions/${n}/restore`,
      );
      setNotice(`Version ${n} restored as version ${version.number}.`);
      await load();
    } catch (err) {
      setError(errorMessage((err as Error).message));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 text-sm">
      <div className="flex items-start gap-3">
        <div className="mr-auto">
          <h2 className="text-base font-semibold">Versions</h2>
          <p className="text-muted-foreground">Every run saves a version you can go back to.</p>
        </div>
        <Button variant="ghost" size="sm" onClick={() => void load()}>
          <RefreshCw />
          Refresh
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-success flex items-center gap-2 font-medium">
          <CircleCheck className="size-4" aria-hidden />
          {notice}
        </p>
      )}
      {versions === null ? (
        <p className="text-muted-foreground flex items-center gap-2">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          Loading versions…
        </p>
      ) : versions.length === 0 ? (
        <div className="animate-enter flex flex-col items-center gap-3 rounded-2xl border border-dashed px-6 py-10 text-center">
          <span className="bg-card text-muted-foreground flex size-10 items-center justify-center rounded-xl border shadow-xs">
            <History className="size-5" aria-hidden />
          </span>
          <div>
            <p className="font-medium">No versions yet.</p>
            <p className="text-muted-foreground">Send a change from Chat to save the first one.</p>
          </div>
        </div>
      ) : (
        <ol className="flex flex-col gap-2">
          {versions.map((v) => (
            <li key={v.id} className="bg-card animate-enter rounded-xl border p-3 shadow-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="bg-primary text-primary-foreground rounded-full px-2 py-0.5 text-xs font-medium tabular-nums">
                  v{v.number}
                </span>
                <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-xs">
                  {v.source}
                </span>
                <span className="text-muted-foreground ml-auto text-xs">
                  {new Date(v.createdAt).toLocaleString()}
                </span>
              </div>
              {v.summary && <p className="mt-2 leading-relaxed whitespace-pre-wrap">{v.summary}</p>}
              <div className="mt-3 flex gap-2">
                <a
                  href={versionPreviewUrl(slug, v.number, rootDomain)}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Open preview of version ${v.number}`}
                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                >
                  <ExternalLink />
                  Preview
                </a>
                {canRestore && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy !== null}
                    aria-label={`Restore version ${v.number}`}
                    onClick={() => void restore(v.number)}
                  >
                    {busy === v.number ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                    {busy === v.number ? 'Restoring…' : 'Restore'}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

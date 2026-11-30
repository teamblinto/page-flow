'use client';

import { useCallback, useEffect, useState } from 'react';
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
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-sm">
      <div className="flex items-center">
        <h2 className="mr-auto font-semibold">Versions</h2>
        <Button variant="ghost" size="sm" onClick={() => void load()}>
          Refresh
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {versions === null ? (
        <p className="text-muted-foreground">Loading…</p>
      ) : versions.length === 0 ? (
        <p className="text-muted-foreground">No versions yet.</p>
      ) : (
        <ol className="space-y-2">
          {versions.map((v) => (
            <li key={v.id} className="rounded-md border p-3">
              <div className="flex items-center gap-2">
                <span className="font-medium">v{v.number}</span>
                <span className="text-muted-foreground text-xs">
                  {v.source} · {new Date(v.createdAt).toLocaleString()}
                </span>
              </div>
              {v.summary && <p className="mt-1 whitespace-pre-wrap">{v.summary}</p>}
              <div className="mt-2 flex gap-2">
                <a
                  href={versionPreviewUrl(slug, v.number, rootDomain)}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Open preview of version ${v.number}`}
                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                >
                  Preview
                </a>
                {canRestore && (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy !== null}
                    aria-label={`Restore version ${v.number}`}
                    onClick={() => void restore(v.number)}
                  >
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

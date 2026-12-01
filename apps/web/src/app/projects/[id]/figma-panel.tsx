'use client';

import { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CircleCheck, Dot, Frame, Loader2, Settings } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import type { FigmaImportView } from '@/lib/figma-imports';
import { type Connected, importErrorMessage, importFormState } from './figma-import';
import { FigmaMappingReview } from './figma-mapping';
import { describe, parseRunEvent, post } from './run-client';

const SETTINGS_HREF = '/settings/api-keys';

/** D29: start a Figma import instead of a brief, follow it, then show what each section became. */
export function FigmaPanel({ projectId }: { projectId: string }) {
  const router = useRouter();
  const urlId = useId();
  const tokensId = useId();
  const [connected, setConnected] = useState<Connected>(null);
  const [url, setUrl] = useState('');
  const [tokensText, setTokensText] = useState('');
  const [touched, setTouched] = useState(false);
  const [running, setRunning] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<FigmaImportView | null>(null);
  const source = useRef<EventSource | null>(null);

  useEffect(() => () => source.current?.close(), []);

  useEffect(() => {
    const ac = new AbortController();
    fetch('/api/me/figma-token', { signal: ac.signal })
      .then((res) => {
        // Only "a token is saved" matters here; the masked view is not shown.
        void res.body?.cancel();
        setConnected(res.ok);
      })
      .catch(() => {
        if (!ac.signal.aborted) setConnected(false);
      });
    return () => ac.abort();
  }, []);

  const state = importFormState({ url, tokensText }, { connected, running });

  async function showLatest() {
    const res = await fetch(`/api/projects/${projectId}/figma-imports/latest`);
    if (!res.ok) return;
    const data = (await res.json()) as { import: FigmaImportView | null };
    setResult(data.import);
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setTouched(true);
    if (!state.body) return;
    setError(null);
    setLog([]);
    setResult(null);
    setRunning(true);
    try {
      const { runId } = await post<{ runId: string }>(
        `/api/projects/${projectId}/runs`,
        state.body,
      );
      let failed = false;
      source.current?.close();
      const es = new EventSource(`/api/runs/${runId}/events`);
      source.current = es;
      es.onmessage = (msg: MessageEvent<string>) => {
        const event = parseRunEvent(msg.data);
        if (!event) return;
        if (event.type === 'done') {
          es.close();
          setRunning(false);
          if (!failed) {
            void showLatest();
            // The Plan tab reads the new proposed spec on the server.
            router.refresh();
          }
          return;
        }
        if (event.type === 'error') {
          failed = true;
          setError(event.message);
          return;
        }
        const line = describe(event);
        if (line) setLog((prev) => [...prev, line]);
      };
      es.onerror = () => {
        es.close();
        setRunning(false);
        setError('Lost the connection to the import run.');
      };
    } catch (err) {
      const code = (err as Error).message;
      if (code === 'figma_not_connected') setConnected(false);
      setError(importErrorMessage(code));
      setRunning(false);
    }
  }

  const disabled = connected !== true;

  return (
    <div className="flex min-h-0 flex-1 flex-col text-sm">
      <div className="flex flex-1 flex-col gap-5 overflow-y-auto p-4">
        <div className="flex items-start gap-3">
          <span className="bg-card text-muted-foreground flex size-9 shrink-0 items-center justify-center rounded-xl border shadow-xs">
            <Frame className="size-4" aria-hidden />
          </span>
          <div>
            <h2 className="text-base font-semibold">Import from Figma</h2>
            <p className="text-muted-foreground">
              Instead of a brief, paste a link to one frame. Each section becomes a kit component,
              or a custom section built after generation. You review the plan before anything is
              built.
            </p>
          </div>
        </div>

        {connected === false && (
          <p
            role="status"
            className="bg-muted/60 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl p-3"
          >
            Connect your Figma account to import designs.
            <Link
              href={SETTINGS_HREF}
              className="text-foreground focus-visible:ring-ring/50 inline-flex items-center gap-1 rounded-md font-medium underline underline-offset-4 outline-none focus-visible:ring-[3px]"
            >
              <Settings className="size-3.5" aria-hidden />
              Open Settings
            </Link>
          </p>
        )}

        <form onSubmit={(e) => void onSubmit(e)} className="flex flex-col gap-4">
          <fieldset disabled={disabled || running} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor={urlId} className="text-sm font-medium">
                Frame link
              </label>
              <Input
                id={urlId}
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                onBlur={() => setTouched(true)}
                placeholder="https://www.figma.com/design/…?node-id=…"
                maxLength={2048}
                aria-invalid={touched && state.urlError ? true : undefined}
                aria-describedby={touched && state.urlError ? `${urlId}-error` : undefined}
              />
              {touched && state.urlError && (
                <p id={`${urlId}-error`} role="alert" className="text-destructive text-xs">
                  {state.urlError}
                </p>
              )}
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor={tokensId} className="text-sm font-medium">
                Token export (JSON)
                <span className="text-muted-foreground font-normal"> · optional</span>
              </label>
              <Textarea
                id={tokensId}
                value={tokensText}
                onChange={(e) => setTokensText(e.target.value)}
                placeholder='{ "color": { "primary": "#1a4d80" } }'
                spellCheck={false}
                rows={4}
                className="max-h-48 font-mono text-xs"
                aria-invalid={state.tokensError ? true : undefined}
                aria-describedby={state.tokensError ? `${tokensId}-error` : undefined}
              />
              {state.tokensError && (
                <p id={`${tokensId}-error`} role="alert" className="text-destructive text-xs">
                  {state.tokensError}
                </p>
              )}
            </div>
          </fieldset>
          <Button type="submit" disabled={state.blocked !== null}>
            {running || connected === null ? <Loader2 className="animate-spin" /> : <Frame />}
            {running ? 'Importing…' : 'Import frame'}
          </Button>
        </form>

        <div aria-live="polite" className="flex flex-col gap-2">
          {log.length > 0 && (
            <ol className="bg-muted/60 text-muted-foreground flex flex-col gap-1 rounded-xl p-3 text-xs">
              {log.map((line, i) => (
                <li key={i} className="animate-fade flex items-start gap-1.5">
                  <Dot className="-mx-1 size-4 shrink-0" aria-hidden />
                  {line}
                </li>
              ))}
            </ol>
          )}
          {result && (
            <p className="text-success flex items-center gap-2 font-medium">
              <CircleCheck className="size-4" aria-hidden />
              Imported. Review and approve the plan in the Plan tab.
            </p>
          )}
        </div>
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        {result && <FigmaMappingReview projectId={projectId} figmaImport={result} />}
      </div>
    </div>
  );
}

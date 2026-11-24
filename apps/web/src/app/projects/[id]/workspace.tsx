'use client';

import { useEffect, useRef, useState } from 'react';
import { Monitor, Smartphone, Tablet } from 'lucide-react';
import { DEV_CONTAINER_IDLE_MS, type RunEvent } from '@page-flow/shared';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

type Entry = { role: 'user' | 'assistant' | 'event'; text: string };

const WIDTHS = {
  desktop: { width: '100%', icon: Monitor },
  tablet: { width: '768px', icon: Tablet },
  mobile: { width: '390px', icon: Smartphone },
} as const;

async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

function describe(e: RunEvent): string | null {
  switch (e.type) {
    case 'status':
      return `Status: ${e.status}`;
    case 'tool_call':
      return `Tool: ${e.name}`;
    case 'tool_result':
      return e.isError ? 'Tool failed' : null;
    case 'file_diff':
      return `Changed ${e.path}`;
    case 'check_result':
      return e.ok ? 'Checks passed' : `Checks failed: ${e.errors.join('; ')}`;
    case 'version_created':
      return `Version ${e.number} saved`;
    case 'error':
      return `Error: ${e.message}`;
    default:
      return null;
  }
}

export function Workspace({
  projectId,
  projectName,
  runKinds,
}: {
  projectId: string;
  projectName: string;
  runKinds: string[];
}) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [message, setMessage] = useState('');
  const [kind, setKind] = useState('edit');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [iframeSrc, setIframeSrc] = useState<string | null>(null);
  const [device, setDevice] = useState<keyof typeof WIDTHS>('desktop');
  const source = useRef<EventSource | null>(null);

  useEffect(() => () => source.current?.close(), []);

  useEffect(() => {
    if (!iframeSrc) return;
    const id = setInterval(() => {
      post(`/api/projects/${projectId}/sandbox/session`, {}).catch(() => {});
    }, DEV_CONTAINER_IDLE_MS * 0.4);
    return () => clearInterval(id);
  }, [iframeSrc, projectId]);

  function follow(runId: string) {
    source.current?.close();
    const es = new EventSource(`/api/runs/${runId}/events`);
    source.current = es;
    es.onmessage = (msg: MessageEvent<string>) => {
      const event = JSON.parse(msg.data) as RunEvent;
      if (event.type === 'done') {
        es.close();
        setRunning(false);
        return;
      }
      setEntries((prev) => {
        if (event.type === 'text_delta') {
          const last = prev.at(-1);
          if (last?.role === 'assistant')
            return [...prev.slice(0, -1), { ...last, text: last.text + event.delta }];
          return [...prev, { role: 'assistant', text: event.delta }];
        }
        const text = describe(event);
        return text ? [...prev, { role: 'event', text }] : prev;
      });
    };
  }

  async function onSend(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setRunning(true);
    const text = message.trim();
    try {
      const { runId } = await post<{ runId: string }>(`/api/projects/${projectId}/runs`, {
        kind,
        ...(text ? { message: text } : {}),
      });
      if (text) setEntries((prev) => [...prev, { role: 'user', text }]);
      setMessage('');
      follow(runId);
    } catch (err) {
      setError(
        err instanceof Error && err.message === 'run_active'
          ? 'A run is already in progress.'
          : 'Could not start the run.',
      );
      setRunning(false);
    }
  }

  async function startPreview() {
    setError(null);
    try {
      const { authUrl } = await post<{ authUrl: string }>(
        `/api/projects/${projectId}/sandbox/session`,
        {},
      );
      setIframeSrc(authUrl);
    } catch {
      setError('Could not start the preview.');
    }
  }

  return (
    <div className="grid h-screen grid-cols-[minmax(320px,400px)_1fr]">
      <section className="flex min-h-0 flex-col border-r" aria-label="Chat">
        <header className="border-b px-4 py-3 font-semibold">{projectName}</header>
        <ol className="flex-1 space-y-3 overflow-y-auto p-4 text-sm" aria-live="polite">
          {entries.map((entry, i) => (
            <li
              key={i}
              className={cn(
                'whitespace-pre-wrap',
                entry.role === 'user' &&
                  'bg-primary text-primary-foreground ml-8 rounded-lg px-3 py-2',
                entry.role === 'assistant' && 'bg-muted mr-8 rounded-lg px-3 py-2',
                entry.role === 'event' && 'text-muted-foreground text-xs',
              )}
            >
              {entry.text}
            </li>
          ))}
        </ol>
        <form onSubmit={onSend} className="flex flex-col gap-2 border-t p-4">
          {error && (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          )}
          <Textarea
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="Describe a change…"
            aria-label="Message"
            maxLength={10_000}
          />
          <div className="flex gap-2">
            <select
              value={kind}
              onChange={(e) => setKind(e.target.value)}
              aria-label="Run kind"
              className="border-input rounded-md border bg-transparent px-2 text-sm"
            >
              {runKinds.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
            <Button type="submit" disabled={running} className="flex-1">
              {running ? 'Running…' : 'Send'}
            </Button>
          </div>
        </form>
      </section>

      <section className="bg-muted/40 flex min-h-0 flex-col" aria-label="Preview">
        <div className="flex items-center gap-1 border-b px-4 py-2">
          {(Object.keys(WIDTHS) as (keyof typeof WIDTHS)[]).map((d) => {
            const Icon = WIDTHS[d].icon;
            return (
              <Button
                key={d}
                variant={device === d ? 'secondary' : 'ghost'}
                size="icon"
                aria-label={d}
                aria-pressed={device === d}
                onClick={() => setDevice(d)}
              >
                <Icon />
              </Button>
            );
          })}
          <Button variant="outline" size="sm" className="ml-auto" onClick={startPreview}>
            {iframeSrc ? 'Reload preview' : 'Start preview'}
          </Button>
        </div>
        <div className="flex flex-1 justify-center overflow-auto p-4">
          {iframeSrc ? (
            <iframe
              key={iframeSrc}
              src={iframeSrc}
              title="Live preview"
              sandbox="allow-scripts allow-same-origin allow-forms"
              className="h-full rounded-md border bg-white shadow-sm"
              style={{ width: WIDTHS[device].width }}
            />
          ) : (
            <p className="text-muted-foreground self-center text-sm">
              The live preview appears here.
            </p>
          )}
        </div>
      </section>
    </div>
  );
}

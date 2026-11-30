'use client';

import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Monitor, Smartphone, Tablet } from 'lucide-react';
import {
  DEV_CONTAINER_IDLE_MS,
  type RunEvent,
  type SandboxSessionResponse,
} from '@page-flow/shared';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { BriefPanel } from './brief-panel';
import { HistoryPanel } from './history-panel';
import { type ShareLink, SharingPanel } from './sharing-panel';
import { PlanPanel, type ProposedPlan } from './plan-panel';
import { describe, post } from './run-client';

const TABS = {
  chat: 'Chat',
  brief: 'Brief',
  plan: 'Plan',
  history: 'History',
  sharing: 'Sharing',
} as const;

type Entry = { role: 'user' | 'assistant' | 'event'; text: string };

const WIDTHS = {
  desktop: { width: '100%', icon: Monitor },
  tablet: { width: '768px', icon: Tablet },
  mobile: { width: '390px', icon: Smartphone },
} as const;

export function Workspace({
  projectId,
  projectName,
  runKinds,
  plan,
  sharing,
  syncBadge,
}: {
  projectId: string;
  projectName: string;
  runKinds: string[];
  plan: ProposedPlan | null;
  sharing: {
    slug: string;
    rootDomain: string;
    role: string;
    previewPublic: boolean;
    links: ShareLink[];
  };
  syncBadge?: ReactNode;
}) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [message, setMessage] = useState('');
  const [kind, setKind] = useState('edit');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [iframeSrc, setIframeSrc] = useState<string | null>(null);
  // D26: all dev slots were taken, so the frame shows the last built preview.
  const [previewBusy, setPreviewBusy] = useState(false);
  const [device, setDevice] = useState<keyof typeof WIDTHS>('desktop');
  const [tab, setTab] = useState<keyof typeof TABS>('chat');
  const source = useRef<EventSource | null>(null);

  useEffect(() => () => source.current?.close(), []);

  // Keeps the dev container alive; the built preview needs none.
  useEffect(() => {
    if (!iframeSrc || previewBusy) return;
    const id = setInterval(() => {
      post(`/api/projects/${projectId}/sandbox/session`, {}).catch(() => {});
    }, DEV_CONTAINER_IDLE_MS * 0.4);
    return () => clearInterval(id);
  }, [iframeSrc, previewBusy, projectId]);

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
      const { mode, authUrl } = await post<SandboxSessionResponse>(
        `/api/projects/${projectId}/sandbox/session`,
        {},
      );
      setPreviewBusy(mode === 'built');
      setIframeSrc(authUrl);
    } catch {
      setError('Could not start the preview.');
    }
  }

  return (
    <div className="grid h-screen grid-cols-[minmax(320px,400px)_1fr]">
      <section className="flex min-h-0 flex-col border-r" aria-label="Project">
        <header className="flex items-center gap-1 border-b px-4 py-2">
          <span className="mr-auto font-semibold">{projectName}</span>
          {(Object.keys(TABS) as (keyof typeof TABS)[])
            .filter((t) => t !== 'sharing' || sharing.role === 'admin')
            .map((t) => (
              <Button
                key={t}
                variant={tab === t ? 'secondary' : 'ghost'}
                size="sm"
                aria-pressed={tab === t}
                onClick={() => setTab(t)}
              >
                {TABS[t]}
              </Button>
            ))}
        </header>
        {syncBadge}
        {/* Both panes stay mounted so switching tabs keeps drafts and open streams. */}
        <div hidden={tab !== 'brief'} className="flex min-h-0 flex-1 flex-col">
          <BriefPanel projectId={projectId} />
        </div>
        <div hidden={tab !== 'plan'} className="flex min-h-0 flex-1 flex-col">
          <PlanPanel projectId={projectId} plan={plan} />
        </div>
        <div hidden={tab !== 'history'} className="flex min-h-0 flex-1 flex-col">
          <HistoryPanel
            projectId={projectId}
            slug={sharing.slug}
            rootDomain={sharing.rootDomain}
            canRestore={sharing.role !== 'viewer'}
            active={tab === 'history'}
          />
        </div>
        {sharing.role === 'admin' && (
          <div hidden={tab !== 'sharing'} className="flex min-h-0 flex-1 flex-col">
            <SharingPanel projectId={projectId} {...sharing} />
          </div>
        )}
        <div hidden={tab !== 'chat'} className="flex min-h-0 flex-1 flex-col">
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
        </div>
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
            {previewBusy ? 'Try live preview' : iframeSrc ? 'Reload preview' : 'Start preview'}
          </Button>
        </div>
        {previewBusy && (
          <p role="status" className="border-b bg-amber-50 px-4 py-2 text-sm text-amber-900">
            Live preview busy: showing the last built version. Edits still run; reload to see them
            once built, or try the live preview again in a few minutes.
          </p>
        )}
        <div className="flex flex-1 justify-center overflow-auto p-4">
          {iframeSrc ? (
            // allow-same-origin is safe here: the preview runs on its own origin, and every builder
            // response sends frame-ancestors 'none', so no builder page can load in this frame.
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

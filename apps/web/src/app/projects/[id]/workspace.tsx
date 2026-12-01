'use client';

import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowUp,
  ChevronLeft,
  Dot,
  Globe,
  Loader2,
  Monitor,
  Play,
  RotateCw,
  Smartphone,
  Sparkles,
  Tablet,
  TriangleAlert,
} from 'lucide-react';
import {
  DEV_CONTAINER_IDLE_MS,
  type RunEvent,
  type SandboxSessionResponse,
} from '@page-flow/shared';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import type { FigmaImportView } from '@/lib/figma-imports';
import { BriefPanel } from './brief-panel';
import { FigmaPanel } from './figma-panel';
import { HistoryPanel } from './history-panel';
import { previewUrl } from './history-sharing';
import { type ShareLink, SharingPanel } from './sharing-panel';
import { PlanPanel, type ProposedPlan } from './plan-panel';
import { describe, post } from './run-client';

const TABS = {
  chat: 'Chat',
  brief: 'Brief',
  figma: 'Figma',
  plan: 'Plan',
  history: 'History',
  sharing: 'Sharing',
} as const;
type Tab = keyof typeof TABS;

type Entry = { role: 'user' | 'assistant' | 'event'; text: string };

const WIDTHS = {
  desktop: { width: '100%', icon: Monitor },
  tablet: { width: '768px', icon: Tablet },
  mobile: { width: '390px', icon: Smartphone },
} as const;

const EXAMPLES = [
  'Make the hero headline shorter and punchier',
  'Add a testimonials section after the features',
  'Use a warmer colour for the call-to-action buttons',
];

export function Workspace({
  projectId,
  projectName,
  runKinds,
  plan,
  figmaImport,
  sharing,
  syncBadge,
  initialTab,
}: {
  projectId: string;
  projectName: string;
  runKinds: string[];
  plan: ProposedPlan | null;
  /** The latest Figma import when it produced `plan`. */
  figmaImport: FigmaImportView | null;
  sharing: {
    slug: string;
    rootDomain: string;
    role: string;
    previewPublic: boolean;
    links: ShareLink[];
  };
  syncBadge?: ReactNode;
  /** From `?tab=`; ignored unless it names a tab this user can see. */
  initialTab?: string;
}) {
  const tabs = (Object.keys(TABS) as Tab[]).filter(
    (t) =>
      (t !== 'sharing' || sharing.role === 'admin') &&
      // Starting an import needs member; viewers still see the mapping in the Plan tab.
      (t !== 'figma' || sharing.role !== 'viewer'),
  );
  const [entries, setEntries] = useState<Entry[]>([]);
  const [message, setMessage] = useState('');
  const [kind, setKind] = useState('edit');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [iframeSrc, setIframeSrc] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  // D26: all dev slots were taken, so the frame shows the last built preview.
  const [previewBusy, setPreviewBusy] = useState(false);
  const [device, setDevice] = useState<keyof typeof WIDTHS>('desktop');
  const [tab, setTab] = useState<Tab>(() => tabs.find((t) => t === initialTab) ?? 'chat');
  // Below md only one column fits; this picks which.
  const [view, setView] = useState<'project' | 'preview'>('project');
  const source = useRef<EventSource | null>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const previewHost = new URL(previewUrl(sharing.slug, sharing.rootDomain)).host;

  useEffect(() => () => source.current?.close(), []);

  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [entries]);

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

  function onComposerKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (!running) e.currentTarget.form?.requestSubmit();
  }

  async function startPreview() {
    setPreviewError(null);
    setStarting(true);
    try {
      const { mode, authUrl } = await post<SandboxSessionResponse>(
        `/api/projects/${projectId}/sandbox/session`,
        {},
      );
      setPreviewBusy(mode === 'built');
      setIframeSrc(authUrl);
    } catch {
      setPreviewError('Could not start the preview.');
    } finally {
      setStarting(false);
    }
  }

  function onTabKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const i = tabs.indexOf(tab);
    const next =
      e.key === 'ArrowRight'
        ? tabs[(i + 1) % tabs.length]
        : e.key === 'ArrowLeft'
          ? tabs[(i - 1 + tabs.length) % tabs.length]
          : e.key === 'Home'
            ? tabs[0]
            : e.key === 'End'
              ? tabs.at(-1)
              : undefined;
    if (!next) return;
    e.preventDefault();
    setTab(next);
    document.getElementById(`tab-${next}`)?.focus();
  }

  const previewLabel = previewBusy
    ? 'Try live preview'
    : iframeSrc
      ? 'Reload preview'
      : 'Start preview';
  const thinking = running && entries.at(-1)?.role !== 'assistant';

  return (
    <div className="bg-background flex h-dvh flex-col">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b px-3 md:px-4">
        <Link
          href="/projects"
          aria-label="Back to projects"
          className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring/50 flex h-8 items-center gap-0.5 rounded-lg pr-2.5 pl-1.5 text-sm transition-colors outline-none focus-visible:ring-[3px]"
        >
          <ChevronLeft className="size-4" aria-hidden />
          Projects
        </Link>
        <span aria-hidden className="bg-border h-5 w-px" />
        <h1 className="min-w-0 truncate text-sm font-semibold">{projectName}</h1>
        {syncBadge}
        <div className="bg-muted ml-auto inline-flex rounded-lg p-0.5 md:hidden">
          {(['project', 'preview'] as const).map((v) => (
            <button
              key={v}
              type="button"
              aria-pressed={view === v}
              onClick={() => setView(v)}
              className={cn(
                'focus-visible:ring-ring/50 h-8 rounded-md px-3 text-xs font-medium capitalize transition-colors outline-none focus-visible:ring-[3px]',
                view === v ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground',
              )}
            >
              {v}
            </button>
          ))}
        </div>
      </header>

      <div className="grid min-h-0 flex-1 md:grid-cols-[minmax(340px,420px)_1fr]">
        <section
          className={cn(
            'min-h-0 flex-col md:flex md:border-r',
            view === 'project' ? 'flex' : 'hidden',
          )}
          aria-label="Project"
        >
          <div
            role="tablist"
            aria-label="Project sections"
            onKeyDown={onTabKeyDown}
            className="flex shrink-0 gap-1 no-scrollbar overflow-x-auto border-b px-3"
          >
            {tabs.map((t) => (
              <button
                key={t}
                id={`tab-${t}`}
                type="button"
                role="tab"
                aria-selected={tab === t}
                aria-controls={`panel-${t}`}
                tabIndex={tab === t ? 0 : -1}
                onClick={() => setTab(t)}
                className={cn(
                  'focus-visible:ring-ring/50 relative h-10 rounded-md px-2.5 text-sm font-medium transition-colors outline-none focus-visible:ring-[3px]',
                  'after:absolute after:inset-x-2 after:-bottom-px after:h-0.5 after:rounded-full after:transition-colors',
                  tab === t
                    ? 'text-foreground after:bg-foreground'
                    : 'text-muted-foreground hover:text-foreground after:bg-transparent',
                )}
              >
                {TABS[t]}
              </button>
            ))}
          </div>
          {/* All panes stay mounted so switching tabs keeps drafts and open streams. */}
          <Pane id="brief" tab={tab}>
            <BriefPanel projectId={projectId} />
          </Pane>
          {sharing.role !== 'viewer' && (
            <Pane id="figma" tab={tab}>
              <FigmaPanel projectId={projectId} />
            </Pane>
          )}
          <Pane id="plan" tab={tab}>
            <PlanPanel projectId={projectId} plan={plan} figmaImport={figmaImport} />
          </Pane>
          <Pane id="history" tab={tab}>
            <HistoryPanel
              projectId={projectId}
              slug={sharing.slug}
              rootDomain={sharing.rootDomain}
              canRestore={sharing.role !== 'viewer'}
              active={tab === 'history'}
            />
          </Pane>
          {sharing.role === 'admin' && (
            <Pane id="sharing" tab={tab}>
              <SharingPanel projectId={projectId} {...sharing} />
            </Pane>
          )}
          <Pane id="chat" tab={tab}>
            {entries.length === 0 ? (
              <div className="animate-enter flex flex-1 flex-col justify-end gap-4 overflow-y-auto p-5">
                <div className="flex flex-col gap-1.5">
                  <span className="bg-card text-brand flex size-9 items-center justify-center rounded-xl border shadow-xs">
                    <Sparkles className="size-4" aria-hidden />
                  </span>
                  <h2 className="mt-2 text-base font-semibold">What should we change?</h2>
                  <p className="text-muted-foreground text-sm">
                    Describe an edit in plain words and watch it land in the preview. Try one of
                    these:
                  </p>
                </div>
                <ul className="flex flex-col gap-2">
                  {EXAMPLES.map((ex) => (
                    <li key={ex}>
                      <button
                        type="button"
                        onClick={() => {
                          setMessage(ex);
                          inputRef.current?.focus();
                        }}
                        className="bg-card hover:bg-accent hover:border-foreground/20 focus-visible:ring-ring/50 w-full rounded-xl border px-3.5 py-2.5 text-left text-sm transition-colors outline-none focus-visible:ring-[3px]"
                      >
                        {ex}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <ol
                ref={listRef}
                className="flex flex-1 flex-col gap-3 overflow-y-auto p-4 text-sm"
                aria-live="polite"
              >
                {entries.map((entry, i) => (
                  <li
                    key={i}
                    className={cn(
                      'animate-enter whitespace-pre-wrap',
                      entry.role === 'user' &&
                        'bg-primary text-primary-foreground ml-auto max-w-[85%] rounded-2xl rounded-br-md px-3.5 py-2',
                      entry.role === 'assistant' && 'max-w-[92%] leading-relaxed',
                      entry.role === 'event' &&
                        'text-muted-foreground -my-1 flex items-start gap-1 text-xs',
                    )}
                  >
                    {entry.role === 'event' && (
                      <Dot className="-mx-1 size-4 shrink-0" aria-hidden />
                    )}
                    {entry.text}
                  </li>
                ))}
                {thinking && (
                  <li className="text-muted-foreground animate-fade flex items-center gap-2 text-xs">
                    <Loader2 className="size-3.5 animate-spin" aria-hidden />
                    Working…
                  </li>
                )}
              </ol>
            )}
            <form onSubmit={onSend} className="flex shrink-0 flex-col gap-2 p-3 pt-0">
              {error && (
                <p role="alert" className="text-destructive px-1 text-sm">
                  {error}
                </p>
              )}
              <div className="bg-card has-[textarea:focus-visible]:border-ring has-[textarea:focus-visible]:ring-ring/50 rounded-2xl border shadow-sm transition-[border-color,box-shadow] duration-150 has-[textarea:focus-visible]:ring-[3px]">
                <Textarea
                  ref={inputRef}
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  onKeyDown={onComposerKeyDown}
                  placeholder="Describe a change…"
                  aria-label="Message"
                  maxLength={10_000}
                  rows={2}
                  className="max-h-48 min-h-14 resize-none border-0 bg-transparent px-3.5 pt-3 shadow-none focus-visible:ring-0"
                />
                <div className="flex items-center gap-2 px-2.5 pb-2.5">
                  <select
                    value={kind}
                    onChange={(e) => setKind(e.target.value)}
                    aria-label="Run kind"
                    className="bg-muted hover:bg-accent focus-visible:ring-ring/50 h-8 cursor-pointer rounded-full px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-[3px]"
                  >
                    {runKinds.map((k) => (
                      <option key={k} value={k}>
                        {k}
                      </option>
                    ))}
                  </select>
                  <Button
                    type="submit"
                    size="icon"
                    disabled={running}
                    aria-label="Send"
                    className="ml-auto size-8 rounded-full"
                  >
                    {running ? <Loader2 className="animate-spin" /> : <ArrowUp />}
                  </Button>
                </div>
              </div>
            </form>
          </Pane>
        </section>

        <section
          className={cn(
            'bg-muted/50 min-h-0 flex-col md:flex',
            view === 'preview' ? 'flex' : 'hidden',
          )}
          aria-label="Preview"
        >
          <div className="bg-background flex h-12 shrink-0 items-center gap-2 border-b px-3">
            <div className="bg-muted inline-flex rounded-lg p-0.5">
              {(Object.keys(WIDTHS) as (keyof typeof WIDTHS)[]).map((d) => {
                const Icon = WIDTHS[d].icon;
                return (
                  <Button
                    key={d}
                    variant="ghost"
                    size="icon"
                    aria-label={d}
                    aria-pressed={device === d}
                    onClick={() => setDevice(d)}
                    className={cn(
                      'size-8 rounded-md',
                      device === d
                        ? 'bg-card text-foreground hover:bg-card shadow-xs'
                        : 'text-muted-foreground',
                    )}
                  >
                    <Icon />
                  </Button>
                );
              })}
            </div>
            <div className="bg-muted text-muted-foreground flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-full px-3 text-xs">
              <Globe className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">{previewHost}</span>
            </div>
            {iframeSrc && (
              <Button variant="outline" size="sm" onClick={startPreview} disabled={starting}>
                {starting ? <Loader2 className="animate-spin" /> : <RotateCw />}
                {previewLabel}
              </Button>
            )}
          </div>
          {previewBusy && (
            <p
              role="status"
              className="bg-warning/15 border-warning/40 flex items-start gap-2 border-b px-4 py-2 text-sm"
            >
              <TriangleAlert className="text-warning mt-0.5 size-4 shrink-0" aria-hidden />
              Live preview busy: showing the last built version. Edits still run; reload to see them
              once built, or try the live preview again in a few minutes.
            </p>
          )}
          {previewError && (
            <p role="alert" className="text-destructive border-b px-4 py-2 text-sm">
              {previewError}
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
                className="animate-fade ease-out-soft h-full max-w-full rounded-xl border bg-white shadow-sm transition-[width] duration-300"
                style={{ width: WIDTHS[device].width }}
              />
            ) : (
              <div className="animate-enter flex flex-col items-center gap-3 self-center text-center">
                <span className="bg-card text-muted-foreground flex size-12 items-center justify-center rounded-2xl border shadow-xs">
                  {starting ? (
                    <Loader2 className="size-5 animate-spin" aria-hidden />
                  ) : (
                    <Monitor className="size-5" aria-hidden />
                  )}
                </span>
                <div role="status">
                  <p className="text-sm font-semibold">
                    {starting ? 'Starting your preview…' : 'Your preview appears here'}
                  </p>
                  <p className="text-muted-foreground text-sm">
                    {starting
                      ? 'This can take a few seconds.'
                      : 'Start a live preview to see your page as you edit it.'}
                  </p>
                </div>
                <Button onClick={startPreview} disabled={starting} className="mt-1">
                  {starting ? <Loader2 className="animate-spin" /> : <Play />}
                  {previewLabel}
                </Button>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

function Pane({ id, tab, children }: { id: Tab; tab: Tab; children: ReactNode }) {
  return (
    <div
      id={`panel-${id}`}
      role="tabpanel"
      aria-labelledby={`tab-${id}`}
      hidden={tab !== id}
      className="flex min-h-0 flex-1 flex-col"
    >
      {children}
    </div>
  );
}

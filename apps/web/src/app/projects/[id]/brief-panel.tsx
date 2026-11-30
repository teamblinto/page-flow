'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Check, ChevronLeft, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import { pageBriefSchema } from '@page-flow/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import {
  type BriefForm,
  type Issue,
  PROOF_KINDS,
  buildIntakeInput,
  formToBrief,
  issueFor,
  toForm,
  toIssues,
} from './brief-form';
import {
  REVIEW_STEP,
  STEPS,
  colorSwatches,
  firstStepWithIssues,
  friendlyMessage,
  issuesForStep,
  replaceStepIssues,
  stepHasData,
  stepOfPath,
  validateStep,
} from './brief-steps';
import { describe, parseRunEvent, post } from './run-client';
import { type PendingUpload, UPLOAD_POLL_MS, isPolling, reconcileUploads } from './uploads';

type Asset = { id: string; filename: string };

type FieldProps = { id: string; 'aria-invalid'?: boolean; 'aria-describedby'?: string };

type Status = 'current' | 'complete' | 'error' | 'untouched';

const BLURB: Record<string, string> = {
  start: 'Paste notes or upload documents and we’ll draft the brief for you.',
  basics: 'Who you are and the one thing this page must achieve.',
  audience: 'Who the page speaks to and how it should sound.',
  cta: 'The main button visitors should press.',
  content: 'What the page says and what you offer.',
  proof: 'Evidence that builds trust, and answers to common questions.',
  brand: 'Colours and fonts the page should use.',
  details: 'Anything the page must respect, and what is still open.',
  review: 'Check each section. You can edit any of them.',
};

const joinLines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join(', ');
const joinNonEmpty = (xs: string[], sep = ', ') =>
  xs
    .map((x) => x.trim())
    .filter(Boolean)
    .join(sep);

const SUMMARY: Record<string, (f: BriefForm) => [string, string][]> = {
  basics: (f) => [
    ['Business name', f.businessName],
    ['Summary', f.summary],
    ['Goal', f.goal],
  ],
  audience: (f) => [
    ['Audience', f.audience],
    ['Tone', f.tone],
  ],
  cta: (f) => [
    ['Label', f.ctaLabel],
    ['Link', f.ctaHref],
  ],
  content: (f) => [
    ['Key messages', joinLines(f.keyMessages)],
    ['Offerings', joinNonEmpty(f.offerings.map((o) => o.name))],
  ],
  proof: (f) => [
    [
      'Proof',
      joinNonEmpty(
        f.proof.map((p) => p.text),
        ' · ',
      ),
    ],
    [
      'FAQs',
      joinNonEmpty(
        f.faqs.map((q) => q.question),
        ' · ',
      ),
    ],
  ],
  brand: (f) => [
    ['Colours', joinLines(f.colors)],
    ['Fonts', joinLines(f.fonts)],
  ],
  details: (f) => [
    ['Constraints', joinLines(f.constraints)],
    ['Open questions', joinLines(f.openQuestions)],
  ],
};

function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  children: (props: FieldProps) => React.ReactNode;
}) {
  const id = useId();
  const errorId = `${id}-error`;
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
        {hint && <span className="text-muted-foreground font-normal"> · {hint}</span>}
      </label>
      {children(error ? { id, 'aria-invalid': true, 'aria-describedby': errorId } : { id })}
      {error && (
        <p id={errorId} role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
    </div>
  );
}

function Issues({ issues }: { issues: Issue[] }) {
  if (!issues.length) return null;
  return (
    <ul role="alert" className="text-destructive list-disc pl-5 text-sm">
      {issues.map((i, n) => (
        <li key={n}>
          {i.path
            ? `${STEPS[stepOfPath(i.path)]?.title ?? i.path}: ${friendlyMessage(i.message)}`
            : i.message}
        </li>
      ))}
    </ul>
  );
}

function StepIcon({ status, n }: { status: Status; n: number }) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-6 shrink-0 items-center justify-center rounded-full border text-xs transition-colors duration-150',
        status === 'current' && 'border-brand text-foreground',
        status === 'complete' && 'bg-primary text-primary-foreground border-primary',
        status === 'error' && 'border-destructive text-destructive',
        status === 'untouched' && 'text-muted-foreground',
      )}
    >
      {status === 'complete' ? (
        <Check className="size-3.5" />
      ) : status === 'error' ? (
        <span className="bg-destructive size-2 rounded-full" />
      ) : status === 'current' ? (
        <span className="bg-brand size-2 rounded-full" />
      ) : (
        n + 1
      )}
    </span>
  );
}

const STATUS_TEXT: Record<Status, string> = {
  current: '',
  complete: ' (complete)',
  error: ' (has errors)',
  untouched: '',
};

export function BriefPanel({
  projectId,
  mode = 'panel',
  onFinished,
  defaultBusinessName = '',
}: {
  projectId: string;
  /** Prefills Business name when the project has no brief yet. */
  defaultBusinessName?: string;
  mode?: 'setup' | 'panel';
  onFinished?: () => void;
}) {
  const router = useRouter();
  const [text, setText] = useState('');
  const [ready, setReady] = useState<Asset[]>([]);
  const [pending, setPending] = useState<PendingUpload[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [running, setRunning] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [intakeIssues, setIntakeIssues] = useState<Issue[]>([]);

  const [revision, setRevision] = useState<number | null>(null);
  const [form, setForm] = useState<BriefForm>(() => ({
    ...toForm(null),
    businessName: defaultBusinessName,
  }));
  const [briefIssues, setBriefIssues] = useState<Issue[]>([]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  // Raw JSON of a stored brief that fails the schema; shown read-only so it is not silently lost.
  const [stale, setStale] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  // Mirrored into a ref because the stream callback outlives the render that created it.
  const dirtyRef = useRef(dirty);
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);
  const source = useRef<EventSource | null>(null);

  // null until the first load decides where to start.
  const [step, setStep] = useState<number | null>(null);
  const [visited, setVisited] = useState<ReadonlySet<number>>(new Set());
  // Bumped on every user navigation so the heading gets focus even when the step is unchanged.
  const [navCount, setNavCount] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const pillList = useRef<HTMLOListElement>(null);
  // Keeps the current step pill visible in the compact layout.
  useEffect(() => {
    pillList.current
      ?.querySelector('[aria-current="step"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [step]);
  useEffect(() => {
    if (navCount) heading.current?.focus();
  }, [navCount]);

  const go = (n: number) => {
    setStep(n);
    setVisited((v) => new Set(v).add(n));
    setNavCount((c) => c + 1);
  };

  const loadBrief = useCallback(
    () =>
      fetch(`/api/projects/${projectId}/brief`)
        .then(async (res) => {
          if (!res.ok) throw new Error();
          const { brief } = (await res.json()) as {
            brief: { revision: number; content: unknown } | null;
          };
          setRevision(brief?.revision ?? null);
          setStep((s) => s ?? (brief ? REVIEW_STEP : 0));
          if (!brief) return;
          const parsed = pageBriefSchema.safeParse(brief.content);
          setForm(toForm(parsed.success ? parsed.data : null));
          setStale(parsed.success ? null : JSON.stringify(brief.content, null, 2));
          setBriefIssues([]);
          setDirty(false);
        })
        .catch(() => {
          setStep((s) => s ?? 0);
          setBriefIssues([{ path: '', message: 'Could not load the brief.' }]);
        }),
    [projectId],
  );

  useEffect(() => {
    void loadBrief();
  }, [loadBrief]);

  useEffect(() => () => source.current?.close(), []);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [dirty]);

  const loadAssets = useCallback(
    (signal: AbortSignal) =>
      fetch(`/api/projects/${projectId}/assets`, { signal })
        .then(async (res) => {
          if (!res.ok) throw new Error();
          const { assets } = (await res.json()) as { assets: Asset[] };
          const ids = new Set(assets.map((a) => a.id));
          setReady(assets);
          setSelected((s) => s.filter((id) => ids.has(id)));
          setPending((p) => reconcileUploads(p, ids, Date.now()));
        })
        .catch(() => {
          if (signal.aborted) return;
          // A failed poll is retried on the next tick; timeouts still apply via Date.now().
          setPending((p) => reconcileUploads(p, new Set(), Date.now()));
        }),
    [projectId],
  );

  useEffect(() => {
    const ac = new AbortController();
    void loadAssets(ac.signal);
    return () => ac.abort();
  }, [loadAssets]);

  const polling = isPolling(pending);
  useEffect(() => {
    if (!polling) return;
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    // A timeout chain, not an interval: the next poll starts only after this one settles.
    const tick = () => {
      timer = setTimeout(() => {
        void loadAssets(ac.signal).then(() => {
          if (!ac.signal.aborted) tick();
        });
      }, UPLOAD_POLL_MS);
    };
    tick();
    return () => {
      ac.abort();
      clearTimeout(timer);
    };
  }, [polling, loadAssets]);

  async function onUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const files = e.target.files;
    if (!files?.length) return;
    setIntakeIssues([]);
    setUploading(true);
    const body = new FormData();
    for (const f of files) body.append('file', f);
    try {
      const res = await fetch(`/api/projects/${projectId}/assets`, { method: 'POST', body });
      const data = (await res.json().catch(() => ({}))) as { assets?: Asset[]; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      const since = Date.now();
      setPending((prev) => [
        ...prev,
        ...(data.assets ?? []).map((a) => ({ id: a.id, filename: a.filename, since })),
      ]);
    } catch (err) {
      setIntakeIssues([{ path: '', message: `Upload failed: ${(err as Error).message}` }]);
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  }

  async function onIntake(e: React.FormEvent) {
    e.preventDefault();
    const input = buildIntakeInput(text, selected);
    if (!input.success) return setIntakeIssues(toIssues(input.error.issues));
    setIntakeIssues([]);
    setRunning(true);
    setLog([]);
    try {
      const { runId } = await post<{ runId: string }>(`/api/projects/${projectId}/runs`, {
        kind: 'intake',
        ...input.data,
      });
      source.current?.close();
      const es = new EventSource(`/api/runs/${runId}/events`);
      source.current = es;
      es.onmessage = (msg: MessageEvent<string>) => {
        const event = parseRunEvent(msg.data);
        if (!event) return;
        if (event.type === 'done') {
          es.close();
          setRunning(false);
          if (
            !dirtyRef.current ||
            confirm('Intake produced a new brief. Discard your unsaved edits and load it?')
          )
            void loadBrief().then(() => go(1));
          return;
        }
        const line = describe(event);
        if (line) setLog((prev) => [...prev, line]);
      };
      es.onerror = () => {
        es.close();
        setRunning(false);
        setIntakeIssues((prev) => [
          ...prev,
          { path: '', message: 'Lost the connection to the intake run.' },
        ]);
      };
    } catch (err) {
      const msg = (err as Error).message;
      setIntakeIssues([
        {
          path: '',
          message:
            msg === 'run_active' ? 'A run is already in progress.' : 'Could not start intake.',
        },
      ]);
      setRunning(false);
    }
  }

  /** Saves the whole brief; `finish` then leaves guided setup. Invalid briefs jump to the first bad step. */
  async function save(finish: boolean) {
    setSaved(null);
    const brief = formToBrief(form);
    if (!brief.success) {
      const issues = toIssues(brief.error.issues);
      setBriefIssues(issues);
      return go(firstStepWithIssues(issues));
    }
    if (stale && !confirm('Replace the stored brief? Its current content will be lost.')) return;
    setBriefIssues([]);
    setSaving(true);
    try {
      const res = await fetch(`/api/projects/${projectId}/brief`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: brief.data }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        brief?: { revision: number };
        error?: string;
        issues?: { path: PropertyKey[]; message: string }[];
      };
      if (!res.ok) {
        const issues = data.issues
          ? // The PUT body wraps the brief in `content`; drop it so paths match the form.
            toIssues(data.issues.map((i) => ({ ...i, path: i.path.slice(1) })))
          : [{ path: '', message: `Save failed: ${data.error ?? `HTTP ${res.status}`}` }];
        setBriefIssues(issues);
        if (data.issues) go(firstStepWithIssues(issues));
        return;
      }
      setRevision(data.brief?.revision ?? null);
      setStale(null);
      setDirty(false);
      setSaved(`Saved revision ${data.brief?.revision}.`);
      if (finish) {
        if (onFinished) onFinished();
        else if (mode === 'setup') router.push(`/projects/${projectId}?tab=plan`);
      }
    } catch {
      setBriefIssues([{ path: '', message: 'Save failed: network error.' }]);
    } finally {
      setSaving(false);
    }
  }

  function onContinue(e: React.FormEvent) {
    e.preventDefault();
    if (step === null) return;
    const next = validateStep(form, step);
    setBriefIssues((all) => replaceStepIssues(all, step, next));
    if (!next.length) go(step + 1);
  }

  if (step === null)
    return (
      <p role="status" className="text-muted-foreground flex items-center gap-2 p-4 text-sm">
        <Loader2 className="size-4 animate-spin" /> Loading brief…
      </p>
    );

  const live = formToBrief(form);
  const liveIssues = live.success ? [] : toIssues(live.error.issues);
  const status = (n: number): Status =>
    issuesForStep(briefIssues, n).length
      ? 'error'
      : n === step
        ? 'current'
        : // An optional step that was only passed through is skipped, not complete.
          (stepHasData(form, n) || (visited.has(n) && !STEPS[n]!.optional)) &&
            !issuesForStep(liveIssues, n).length
          ? 'complete'
          : 'untouched';
  const current = STEPS[step]!;
  const globalIssues = briefIssues.filter((i) => stepOfPath(i.path) === -1);
  const setup = mode === 'setup';

  const set = <K extends keyof BriefForm>(key: K, value: BriefForm[K]) => {
    setDirty(true);
    setSaved(null);
    const next = { ...form, [key]: value };
    setForm(next);
    // Once a step shows errors, re-validate it live so fixed fields clear straight away.
    const s = STEPS.findIndex((st) => (st.keys as readonly string[]).includes(key));
    setBriefIssues((all) =>
      s !== -1 && issuesForStep(all, s).length
        ? replaceStepIssues(all, s, validateStep(next, s))
        : all,
    );
  };
  const bad = (p: string) => {
    const m = issueFor(briefIssues, p);
    return m && friendlyMessage(m);
  };
  const text1 = (
    key: 'businessName' | 'goal' | 'audience' | 'tone' | 'ctaLabel' | 'ctaHref',
    label: string,
    path: string = key,
    placeholder?: string,
  ) => (
    <Field label={label} error={bad(path)}>
      {(p) => (
        <Input
          {...p}
          value={form[key]}
          placeholder={placeholder}
          onChange={(e) => set(key, e.target.value)}
        />
      )}
    </Field>
  );
  const area = (
    key: 'summary' | 'keyMessages' | 'constraints' | 'openQuestions' | 'colors' | 'fonts',
    label: string,
    path: string = key,
    hint?: string,
  ) => (
    <Field label={label} hint={hint} error={bad(path)}>
      {(p) => <Textarea {...p} value={form[key]} onChange={(e) => set(key, e.target.value)} />}
    </Field>
  );
  // Long-tail fields; starts open when the field already has content.
  const more = (filled: boolean, children: React.ReactNode) => (
    <details open={filled || undefined} className="group">
      <summary className="text-muted-foreground hover:text-foreground w-fit cursor-pointer rounded-md text-sm transition-colors duration-150">
        More options
      </summary>
      <div className="animate-fade mt-3 flex flex-col gap-4">{children}</div>
    </details>
  );

  // One editable list of objects; each row has its own labelled inputs and a remove button.
  function rows<K extends 'offerings' | 'proof' | 'faqs'>(
    key: K,
    legend: string,
    plural: string,
    blank: BriefForm[K][number],
    render: (
      row: BriefForm[K][number],
      update: (patch: Partial<BriefForm[K][number]>) => void,
      n: number,
    ) => React.ReactNode,
  ) {
    const list = form[key] as BriefForm[K][number][];
    const write = (next: BriefForm[K][number][]) => set(key, next as BriefForm[K]);
    const name = legend.toLowerCase();
    return (
      <fieldset className="flex flex-col gap-3">
        <legend className="mb-2 text-sm font-medium">{plural}</legend>
        {list.length === 0 && (
          <p className="text-muted-foreground text-sm">No {plural.toLowerCase()} yet.</p>
        )}
        {list.map((row, n) => (
          <div key={n} className="bg-card animate-enter flex flex-col gap-3 rounded-xl border p-3">
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground text-xs font-medium">
                {legend} {n + 1}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-8"
                aria-label={`Remove ${name} ${n + 1}`}
                onClick={() => write(list.toSpliced(n, 1))}
              >
                <Trash2 />
              </Button>
            </div>
            {render(row, (patch) => write(list.with(n, { ...row, ...patch })), n)}
          </div>
        ))}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="self-start"
          onClick={() => write([...list, blank])}
        >
          <Plus /> Add {name}
        </Button>
      </fieldset>
    );
  }

  const stepButton = (n: number, layout: 'vertical' | 'pill') => {
    const s = STEPS[n]!;
    const st = status(n);
    return (
      <li key={s.id} className={layout === 'pill' ? 'shrink-0' : undefined}>
        <button
          type="button"
          aria-current={n === step ? 'step' : undefined}
          onClick={() => go(n)}
          className={cn(
            'hover:bg-accent focus-visible:ring-ring/50 flex min-h-8 items-center gap-2.5 rounded-lg text-left text-sm transition-colors duration-150 outline-none focus-visible:ring-[3px]',
            layout === 'vertical' ? 'w-full px-2 py-1.5' : 'border px-2 py-1 pr-3',
            n === step ? 'bg-accent text-foreground font-medium' : 'text-muted-foreground',
          )}
        >
          <StepIcon status={st} n={n} />
          <span className="flex flex-col">
            <span className="whitespace-nowrap">
              {s.title}
              <span className="sr-only">{STATUS_TEXT[st]}</span>
            </span>
            {layout === 'vertical' && s.optional && n !== 0 && (
              <span className="text-muted-foreground text-xs font-normal">Optional</span>
            )}
          </span>
        </button>
      </li>
    );
  };

  const progress = (
    <div className="flex flex-col gap-2">
      <p className="text-muted-foreground text-xs">
        Step {step + 1} of {STEPS.length} ·{' '}
        <span className="text-foreground font-medium">{current.title}</span>
      </p>
      <div aria-hidden className="bg-muted h-1 overflow-hidden rounded-full">
        <div
          className="bg-brand h-full rounded-full transition-[width] duration-200"
          style={{ width: `${((step + 1) / STEPS.length) * 100}%` }}
        />
      </div>
    </div>
  );

  const pills = (
    <nav aria-label="Brief steps">
      <ol ref={pillList} className="no-scrollbar -mx-1 flex gap-1.5 overflow-x-auto px-1 py-1">
        {STEPS.map((_, n) => stepButton(n, 'pill'))}
      </ol>
    </nav>
  );

  const staleBlock = stale !== null && (
    <div className="flex flex-col gap-2">
      <p role="alert" className="text-destructive text-sm">
        The stored brief does not match the current schema. Its content is shown below; saving
        replaces it.
      </p>
      <pre
        aria-label="Stored brief (read-only)"
        tabIndex={0}
        className="bg-muted max-h-60 overflow-auto rounded-lg p-3 text-xs whitespace-pre-wrap"
      >
        {stale}
      </pre>
    </div>
  );

  const savedNote = saved && (
    <p role="status" className="text-muted-foreground text-sm">
      {saved}
    </p>
  );

  const header = (
    <header className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <h2
          ref={heading}
          tabIndex={-1}
          className={cn(
            'font-semibold tracking-tight outline-none',
            setup ? 'text-2xl' : 'text-base',
          )}
        >
          {current.title}
        </h2>
        {current.optional && step !== 0 && (
          <span className="bg-secondary text-muted-foreground rounded-full px-2 py-0.5 text-xs">
            Optional
          </span>
        )}
      </div>
      <p className="text-muted-foreground text-sm">{BLURB[current.id]}</p>
      {step === REVIEW_STEP && revision !== null && (
        <p className="text-muted-foreground text-xs">Revision {revision}</p>
      )}
    </header>
  );

  const backButton = step > 0 && (
    <Button type="button" variant="ghost" onClick={() => go(step - 1)}>
      <ChevronLeft /> Back
    </Button>
  );

  let body: React.ReactNode;
  if (step === 0) {
    body = (
      <form onSubmit={onIntake} className="flex flex-col gap-5" aria-label="Intake">
        <Field label="Paste text">
          {(p) => (
            <Textarea
              {...p}
              value={text}
              onChange={(e) => setText(e.target.value)}
              maxLength={50_000}
              rows={setup ? 6 : 4}
              placeholder="Website copy, a pitch, meeting notes…"
            />
          )}
        </Field>
        <Field label="Upload files" hint="PDF, DOCX or images">
          {(p) => (
            <Input
              {...p}
              type="file"
              multiple
              accept=".pdf,.docx,image/*"
              disabled={uploading}
              onChange={onUpload}
              className="file:text-foreground file:mr-3 file:border-0 file:bg-transparent file:text-sm file:font-medium"
            />
          )}
        </Field>
        {uploading && (
          <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
            <Loader2 className="size-4 animate-spin" /> Uploading…
          </p>
        )}
        {ready.length > 0 && (
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1.5 text-sm font-medium">Files for intake</legend>
            {ready.map((u) => (
              <label
                key={u.id}
                className="hover:bg-accent flex min-h-9 cursor-pointer items-center gap-2.5 rounded-lg border px-3 transition-colors duration-150"
              >
                <input
                  type="checkbox"
                  className="accent-primary size-4"
                  checked={selected.includes(u.id)}
                  onChange={(e) =>
                    setSelected((s) =>
                      e.target.checked ? [...s, u.id] : s.filter((id) => id !== u.id),
                    )
                  }
                />
                <span className="flex-1 truncate text-sm">{u.filename}</span>
              </label>
            ))}
          </fieldset>
        )}
        <ul aria-live="polite" className="flex flex-col gap-1.5 empty:hidden">
          {pending.map((u) => (
            <li
              key={u.id}
              className="animate-enter flex min-h-9 items-center gap-2 rounded-lg border border-dashed px-3 text-sm"
            >
              <span className="flex-1 truncate">{u.filename}</span>
              {u.timedOut ? (
                <>
                  <span className="text-destructive text-xs">Processing failed or timed out</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={`Check ${u.filename} again`}
                    onClick={() =>
                      setPending((p) =>
                        p.map((x) =>
                          x.id === u.id ? { ...x, since: Date.now(), timedOut: false } : x,
                        ),
                      )
                    }
                  >
                    Retry
                  </Button>
                </>
              ) : (
                <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
                  <Loader2 className="size-3.5 animate-spin" /> Processing…
                </span>
              )}
            </li>
          ))}
        </ul>
        <Issues issues={intakeIssues} />
        {log.length > 0 && (
          <ol
            aria-label="Intake progress"
            aria-live="polite"
            className="bg-muted/50 flex flex-col gap-1.5 rounded-xl p-3 text-xs"
          >
            {log.map((line, i) => {
              const active = running && i === log.length - 1;
              return (
                <li key={i} className="animate-enter flex items-start gap-2">
                  {active ? (
                    <Loader2 className="text-brand mt-px size-3.5 shrink-0 animate-spin" />
                  ) : (
                    <Check className="text-success mt-px size-3.5 shrink-0" />
                  )}
                  <span className={active ? 'text-foreground' : 'text-muted-foreground'}>
                    {line}
                  </span>
                </li>
              );
            })}
          </ol>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
          <Button type="button" variant="ghost" onClick={() => go(1)}>
            {revision === null && stale === null ? 'Skip, I’ll fill it in myself' : 'Continue'}
          </Button>
          <Button type="submit" disabled={running || uploading}>
            {running && <Loader2 className="animate-spin" />}
            {running ? 'Running intake…' : 'Start intake'}
          </Button>
        </div>
      </form>
    );
  } else if (step === REVIEW_STEP) {
    body = (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save(true);
        }}
        className="flex flex-col gap-4"
        aria-label="Review brief"
      >
        {staleBlock}
        <ul className="flex flex-col gap-3">
          {STEPS.slice(1, REVIEW_STEP).map((s, i) => {
            const n = i + 1;
            const hasErrors = issuesForStep(briefIssues, n).length > 0;
            return (
              <li
                key={s.id}
                className={cn(
                  'bg-card animate-enter flex flex-col gap-3 rounded-xl border p-4',
                  hasErrors && 'border-destructive/50',
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="flex items-center gap-2 text-sm font-semibold">
                    {hasErrors && (
                      <span aria-hidden className="bg-destructive size-2 rounded-full" />
                    )}
                    {s.title}
                    {hasErrors && <span className="sr-only">(has errors)</span>}
                  </h3>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={`Edit ${s.title}`}
                    onClick={() => go(n)}
                  >
                    <Pencil /> Edit
                  </Button>
                </div>
                <dl className="grid gap-x-4 gap-y-1.5 text-sm sm:grid-cols-[8rem_1fr]">
                  {SUMMARY[s.id]!(form).map(([label, value]) => (
                    <div key={label} className="contents">
                      <dt className="text-muted-foreground">{label}</dt>
                      <dd
                        className={cn(
                          'line-clamp-2 break-words',
                          !value.trim() && 'text-muted-foreground/70',
                        )}
                      >
                        {value.trim() || 'Not set'}
                      </dd>
                    </div>
                  ))}
                </dl>
                {s.id === 'brand' && colorSwatches(form.colors).length > 0 && (
                  <Swatches colors={colorSwatches(form.colors)} />
                )}
              </li>
            );
          })}
        </ul>
        <Issues issues={briefIssues} />
        {savedNote}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
          {backButton}
          <Button type="submit" disabled={saving}>
            {saving && <Loader2 className="animate-spin" />}
            {saving ? 'Saving…' : setup ? 'Finish' : 'Save brief'}
          </Button>
        </div>
      </form>
    );
  } else {
    const swatches = colorSwatches(form.colors);
    const fields: Record<string, React.ReactNode> = {
      basics: (
        <>
          {text1('businessName', 'Business name')}
          {area('summary', 'Summary')}
          {text1('goal', 'Goal', 'goal', 'e.g. Book a demo')}
        </>
      ),
      audience: (
        <>
          {text1('audience', 'Audience', 'audience', 'e.g. Busy parents in Leeds')}
          {text1('tone', 'Tone', 'tone', 'e.g. Warm and direct')}
        </>
      ),
      cta: (
        <>
          {text1('ctaLabel', 'Primary CTA label', 'primaryCta.label', 'e.g. Book a call')}
          {text1('ctaHref', 'Primary CTA link', 'primaryCta.href', 'https://')}
        </>
      ),
      content: (
        <>
          {area('keyMessages', 'Key messages', 'keyMessages', 'one per line')}
          {rows(
            'offerings',
            'Offering',
            'Offerings',
            { name: '', description: '' },
            (row, update, n) => (
              <>
                <Field label={`Offering ${n + 1} name`} error={bad(`offerings.${n}.name`)}>
                  {(p) => (
                    <Input
                      {...p}
                      value={row.name}
                      onChange={(e) => update({ name: e.target.value })}
                    />
                  )}
                </Field>
                <Field label={`Offering ${n + 1} description`}>
                  {(p) => (
                    <Textarea
                      {...p}
                      value={row.description}
                      onChange={(e) => update({ description: e.target.value })}
                    />
                  )}
                </Field>
              </>
            ),
          )}
        </>
      ),
      proof: (
        <>
          {rows(
            'proof',
            'Proof',
            'Proof',
            { kind: 'other', text: '', attribution: '' },
            (row, update, n) => (
              <>
                <Field label={`Proof ${n + 1} kind`}>
                  {(p) => (
                    <select
                      {...p}
                      value={row.kind}
                      onChange={(e) => update({ kind: e.target.value as typeof row.kind })}
                      className="border-input bg-card focus-visible:border-ring focus-visible:ring-ring/50 h-9 rounded-lg border px-2 text-sm outline-none focus-visible:ring-[3px]"
                    >
                      {PROOF_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {k}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
                <Field label={`Proof ${n + 1} text`} error={bad(`proof.${n}.text`)}>
                  {(p) => (
                    <Textarea
                      {...p}
                      value={row.text}
                      onChange={(e) => update({ text: e.target.value })}
                    />
                  )}
                </Field>
                <Field label={`Proof ${n + 1} attribution`}>
                  {(p) => (
                    <Input
                      {...p}
                      value={row.attribution}
                      onChange={(e) => update({ attribution: e.target.value })}
                    />
                  )}
                </Field>
              </>
            ),
          )}
          {rows('faqs', 'FAQ', 'FAQs', { question: '', answer: '' }, (row, update, n) => (
            <>
              <Field label={`FAQ ${n + 1} question`} error={bad(`faqs.${n}.question`)}>
                {(p) => (
                  <Input
                    {...p}
                    value={row.question}
                    onChange={(e) => update({ question: e.target.value })}
                  />
                )}
              </Field>
              <Field label={`FAQ ${n + 1} answer`} error={bad(`faqs.${n}.answer`)}>
                {(p) => (
                  <Textarea
                    {...p}
                    value={row.answer}
                    onChange={(e) => update({ answer: e.target.value })}
                  />
                )}
              </Field>
            </>
          ))}
        </>
      ),
      brand: (
        <>
          {area('colors', 'Brand colours', 'brand.colors', '#rrggbb, one per line')}
          {swatches.length > 0 && <Swatches colors={swatches} />}
          {more(!!form.fonts.trim(), area('fonts', 'Brand fonts', 'brand.fonts', 'one per line'))}
        </>
      ),
      details: (
        <>
          {area('constraints', 'Constraints', 'constraints', 'one per line')}
          {more(
            !!form.openQuestions.trim(),
            area('openQuestions', 'Open questions', 'openQuestions', 'one per line'),
          )}
        </>
      ),
    };
    const canSkip = current.optional && !stepHasData(form, step);
    body = (
      <form onSubmit={onContinue} className="flex flex-col gap-5" aria-label={current.title}>
        {stale !== null && (
          <p role="alert" className="text-destructive text-sm">
            The stored brief does not match the current schema; see Review.
          </p>
        )}
        {fields[current.id]}
        <Issues issues={globalIssues} />
        {savedNote}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
          {backButton}
          <div className="ml-auto flex items-center gap-2">
            {dirty && live.success && (
              <Button
                type="button"
                variant="ghost"
                disabled={saving}
                onClick={() => void save(false)}
              >
                {saving && <Loader2 className="animate-spin" />}
                Save draft
              </Button>
            )}
            <Button type="submit" variant={canSkip ? 'outline' : 'default'}>
              {canSkip ? 'Skip' : 'Continue'}
            </Button>
          </div>
        </div>
      </form>
    );
  }

  const content = (
    <section key={step} className="animate-enter flex flex-col gap-6">
      {header}
      {body}
    </section>
  );

  if (!setup)
    return (
      <div className="flex flex-1 flex-col gap-5 overflow-y-auto p-4 text-sm">
        <div className="flex flex-col gap-3">
          {progress}
          {pills}
        </div>
        {content}
      </div>
    );

  return (
    <div className="grid gap-8 md:grid-cols-[13rem_1fr]">
      <nav aria-label="Brief steps" className="hidden md:block">
        <ol className="sticky top-6 flex flex-col gap-0.5">
          {STEPS.map((_, n) => stepButton(n, 'vertical'))}
        </ol>
      </nav>
      <div className="flex min-w-0 flex-col gap-6">
        <div className="flex flex-col gap-3 md:hidden">
          {progress}
          {pills}
        </div>
        {content}
      </div>
    </div>
  );
}

function Swatches({ colors }: { colors: string[] }) {
  return (
    <ul aria-label="Colour preview" className="flex flex-wrap gap-2">
      {colors.map((c, i) => (
        <li key={`${c}-${i}`} className="flex items-center gap-1.5 text-xs">
          <span
            aria-hidden
            className="size-5 rounded-md border shadow-xs"
            style={{ backgroundColor: c }}
          />
          <span className="text-muted-foreground font-mono">{c}</span>
        </li>
      ))}
    </ul>
  );
}

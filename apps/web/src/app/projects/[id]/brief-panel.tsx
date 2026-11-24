'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { type AssetStatus, type RunEvent, pageBriefSchema } from '@page-flow/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import {
  type BriefForm,
  type Issue,
  PROOF_KINDS,
  buildIntakeInput,
  formToBrief,
  toForm,
  toIssues,
} from './brief-form';
import { describe, post } from './run-client';

type Upload = { id: string; filename: string; status?: AssetStatus };

const STATUS_TEXT: Record<AssetStatus | 'accepted', string> = {
  pending: 'Processing…',
  ready: 'Ready',
  failed: 'Failed',
  accepted: 'Uploaded',
};

function Field({
  label,
  invalid,
  children,
}: {
  label: string;
  invalid?: boolean;
  children: (props: { id: string; 'aria-invalid'?: boolean }) => React.ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      {children({ id, ...(invalid ? { 'aria-invalid': true } : {}) })}
    </div>
  );
}

function Issues({ issues }: { issues: Issue[] }) {
  if (!issues.length) return null;
  return (
    <ul role="alert" className="text-destructive list-disc pl-5 text-sm">
      {issues.map((i, n) => (
        <li key={n}>{i.path ? `${i.path}: ${i.message}` : i.message}</li>
      ))}
    </ul>
  );
}

export function BriefPanel({ projectId }: { projectId: string }) {
  const [text, setText] = useState('');
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [running, setRunning] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [intakeIssues, setIntakeIssues] = useState<Issue[]>([]);

  const [revision, setRevision] = useState<number | null>(null);
  const [form, setForm] = useState<BriefForm>(() => toForm(null));
  const [briefIssues, setBriefIssues] = useState<Issue[]>([]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const source = useRef<EventSource | null>(null);

  const loadBrief = useCallback(
    () =>
      fetch(`/api/projects/${projectId}/brief`)
        .then(async (res) => {
          if (!res.ok) throw new Error();
          const { brief } = (await res.json()) as {
            brief: { revision: number; content: unknown } | null;
          };
          setRevision(brief?.revision ?? null);
          if (!brief) return;
          const parsed = pageBriefSchema.safeParse(brief.content);
          setForm(toForm(parsed.success ? parsed.data : null));
          setBriefIssues(
            parsed.success
              ? []
              : [{ path: '', message: 'The stored brief does not match the current schema.' }],
          );
        })
        .catch(() => setBriefIssues([{ path: '', message: 'Could not load the brief.' }])),
    [projectId],
  );

  useEffect(() => {
    void loadBrief();
    return () => source.current?.close();
  }, [loadBrief]);

  async function onUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const files = e.target.files;
    if (!files?.length) return;
    setIntakeIssues([]);
    setUploading(true);
    const body = new FormData();
    for (const f of files) body.append('file', f);
    try {
      const res = await fetch(`/api/projects/${projectId}/assets`, { method: 'POST', body });
      const data = (await res.json().catch(() => ({}))) as { assets?: Upload[]; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setUploads((prev) => [...prev, ...(data.assets ?? [])]);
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
        const event = JSON.parse(msg.data) as RunEvent;
        if (event.type === 'done') {
          es.close();
          setRunning(false);
          void loadBrief();
          return;
        }
        const line = describe(event);
        if (line) setLog((prev) => [...prev, line]);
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

  async function onSave(e: React.FormEvent) {
    e.preventDefault();
    setSaved(null);
    const brief = formToBrief(form);
    if (!brief.success) return setBriefIssues(toIssues(brief.error.issues));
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
        setBriefIssues(
          data.issues
            ? // The PUT body wraps the brief in `content`; drop it so paths match the form.
              toIssues(data.issues.map((i) => ({ ...i, path: i.path.slice(1) })))
            : [{ path: '', message: `Save failed: ${data.error ?? `HTTP ${res.status}`}` }],
        );
        return;
      }
      setRevision(data.brief?.revision ?? null);
      setSaved(`Saved revision ${data.brief?.revision}.`);
    } catch {
      setBriefIssues([{ path: '', message: 'Save failed: network error.' }]);
    } finally {
      setSaving(false);
    }
  }

  const set = <K extends keyof BriefForm>(key: K, value: BriefForm[K]) =>
    setForm((f) => ({ ...f, [key]: value }));
  const bad = (p: string) => briefIssues.some((i) => i.path === p || i.path.startsWith(`${p}.`));
  const text1 = (key: 'businessName' | 'goal' | 'audience' | 'tone', label: string) => (
    <Field label={label} invalid={bad(key)}>
      {(p) => <Input {...p} value={form[key]} onChange={(e) => set(key, e.target.value)} />}
    </Field>
  );
  const area = (
    key: 'summary' | 'keyMessages' | 'constraints' | 'openQuestions' | 'colors' | 'fonts',
    label: string,
    path: string = key,
  ) => (
    <Field label={label} invalid={bad(path)}>
      {(p) => <Textarea {...p} value={form[key]} onChange={(e) => set(key, e.target.value)} />}
    </Field>
  );

  // One editable list of objects; each row has its own labelled inputs and a remove button.
  function rows<K extends 'offerings' | 'proof' | 'faqs'>(
    key: K,
    legend: string,
    blank: BriefForm[K][number],
    render: (
      row: BriefForm[K][number],
      update: (patch: Partial<BriefForm[K][number]>) => void,
      n: number,
    ) => React.ReactNode,
  ) {
    const list = form[key] as BriefForm[K][number][];
    const write = (next: BriefForm[K][number][]) => set(key, next as BriefForm[K]);
    return (
      <fieldset className="flex flex-col gap-2 rounded-md border p-3">
        <legend className="px-1 text-sm font-medium">{legend}</legend>
        {list.map((row, n) => (
          <div key={n} className="flex flex-col gap-2 border-b pb-2 last:border-b-0">
            {render(row, (patch) => write(list.with(n, { ...row, ...patch })), n)}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="self-end"
              onClick={() => write(list.toSpliced(n, 1))}
            >
              Remove {legend.toLowerCase()} {n + 1}
            </Button>
          </div>
        ))}
        <Button type="button" variant="outline" size="sm" onClick={() => write([...list, blank])}>
          Add {legend.toLowerCase()}
        </Button>
      </fieldset>
    );
  }

  return (
    <div className="flex-1 space-y-6 overflow-y-auto p-4 text-sm">
      <form onSubmit={onIntake} className="flex flex-col gap-3" aria-labelledby="intake-heading">
        <h2 id="intake-heading" className="font-semibold">
          Intake
        </h2>
        <Field label="Paste text">
          {(p) => (
            <Textarea
              {...p}
              value={text}
              onChange={(e) => setText(e.target.value)}
              maxLength={50_000}
            />
          )}
        </Field>
        <Field label="Upload files">
          {(p) => (
            <Input
              {...p}
              type="file"
              multiple
              accept=".pdf,.docx,image/*"
              disabled={uploading}
              onChange={onUpload}
            />
          )}
        </Field>
        {uploads.length > 0 && (
          <fieldset className="flex flex-col gap-1">
            <legend className="font-medium">Files for intake</legend>
            {uploads.map((u) => (
              <label key={u.id} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  disabled={u.status !== 'ready'}
                  checked={selected.includes(u.id)}
                  onChange={(e) =>
                    setSelected((s) =>
                      e.target.checked ? [...s, u.id] : s.filter((id) => id !== u.id),
                    )
                  }
                />
                <span className="flex-1 truncate">{u.filename}</span>
                <span className="text-muted-foreground text-xs">
                  {STATUS_TEXT[u.status ?? 'accepted']}
                </span>
              </label>
            ))}
          </fieldset>
        )}
        <Issues issues={intakeIssues} />
        <Button type="submit" disabled={running || uploading}>
          {running ? 'Running intake…' : 'Start intake'}
        </Button>
        {log.length > 0 && (
          <ol className="text-muted-foreground space-y-1 text-xs" aria-live="polite">
            {log.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ol>
        )}
      </form>

      <form onSubmit={onSave} className="flex flex-col gap-3" aria-labelledby="brief-heading">
        <h2 id="brief-heading" className="font-semibold">
          Brief {revision !== null && <span className="text-muted-foreground">rev {revision}</span>}
        </h2>
        {text1('businessName', 'Business name')}
        {area('summary', 'Summary')}
        {text1('goal', 'Goal')}
        {text1('audience', 'Audience')}
        {text1('tone', 'Tone')}
        <Field label="Primary CTA label" invalid={bad('primaryCta.label')}>
          {(p) => (
            <Input {...p} value={form.ctaLabel} onChange={(e) => set('ctaLabel', e.target.value)} />
          )}
        </Field>
        <Field label="Primary CTA link" invalid={bad('primaryCta.href')}>
          {(p) => (
            <Input {...p} value={form.ctaHref} onChange={(e) => set('ctaHref', e.target.value)} />
          )}
        </Field>
        {area('keyMessages', 'Key messages (one per line)')}
        {rows('offerings', 'Offering', { name: '', description: '' }, (row, update, n) => (
          <>
            <Field label={`Offering ${n + 1} name`} invalid={bad(`offerings.${n}.name`)}>
              {(p) => (
                <Input {...p} value={row.name} onChange={(e) => update({ name: e.target.value })} />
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
        ))}
        {rows('proof', 'Proof', { kind: 'other', text: '', attribution: '' }, (row, update, n) => (
          <>
            <Field label={`Proof ${n + 1} kind`}>
              {(p) => (
                <select
                  {...p}
                  value={row.kind}
                  onChange={(e) => update({ kind: e.target.value as typeof row.kind })}
                  className="border-input h-9 rounded-md border bg-transparent px-2"
                >
                  {PROOF_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label={`Proof ${n + 1} text`} invalid={bad(`proof.${n}.text`)}>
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
        ))}
        {rows('faqs', 'FAQ', { question: '', answer: '' }, (row, update, n) => (
          <>
            <Field label={`FAQ ${n + 1} question`} invalid={bad(`faqs.${n}.question`)}>
              {(p) => (
                <Input
                  {...p}
                  value={row.question}
                  onChange={(e) => update({ question: e.target.value })}
                />
              )}
            </Field>
            <Field label={`FAQ ${n + 1} answer`} invalid={bad(`faqs.${n}.answer`)}>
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
        {area('constraints', 'Constraints (one per line)')}
        {area('openQuestions', 'Open questions (one per line)')}
        {area('colors', 'Brand colours (#rrggbb, one per line)', 'brand.colors')}
        {area('fonts', 'Brand fonts (one per line)', 'brand.fonts')}
        <Issues issues={briefIssues} />
        {saved && (
          <p role="status" className="text-muted-foreground">
            {saved}
          </p>
        )}
        <Button type="submit" disabled={saving}>
          {saving ? 'Saving…' : 'Save brief'}
        </Button>
      </form>
    </div>
  );
}

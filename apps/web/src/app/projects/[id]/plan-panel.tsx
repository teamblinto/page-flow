'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { approveErrorMessage, type ContrastEvent, contrastRows, parseSpec } from './plan-review';
import { describe, parseRunEvent, post } from './run-client';

export type ProposedPlan = { id: string; spec: unknown; contrast: ContrastEvent[] };

function Swatch({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1 font-mono text-xs">
      <span
        aria-hidden
        className="inline-block size-4 rounded border"
        style={{ backgroundColor: color }}
      />
      <span>
        <span className="sr-only">{label} </span>
        {color}
      </span>
    </span>
  );
}

export function PlanPanel({ projectId, plan }: { projectId: string; plan: ProposedPlan | null }) {
  const router = useRouter();
  const [replanning, setReplanning] = useState(false);
  const [approving, setApproving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  // Id of the spec already sent for approval. The ref guards a fast double-click, which would pass a state check twice; the state drives rendering.
  const approveSent = useRef<string | null>(null);
  const [lockedId, setLockedId] = useState<string | null>(null);
  const source = useRef<EventSource | null>(null);

  useEffect(() => () => source.current?.close(), []);

  const spec = plan ? parseSpec(plan.spec) : null;
  const rows = spec && plan ? contrastRows(spec, plan.contrast) : [];

  async function onReplan() {
    setError(null);
    setStatus(null);
    setReplanning(true);
    setLog([]);
    try {
      const { runId } = await post<{ runId: string }>(`/api/projects/${projectId}/runs`, {
        kind: 'plan',
      });
      source.current?.close();
      const es = new EventSource(`/api/runs/${runId}/events`);
      source.current = es;
      es.onmessage = (msg: MessageEvent<string>) => {
        const event = parseRunEvent(msg.data);
        if (!event) return;
        if (event.type === 'done') {
          es.close();
          setReplanning(false);
          router.refresh();
          return;
        }
        const line = describe(event);
        if (line) setLog((prev) => [...prev, line]);
      };
      es.onerror = () => {
        es.close();
        setReplanning(false);
        setError('Lost the connection to the plan run.');
      };
    } catch (err) {
      setError(
        (err as Error).message === 'run_active'
          ? 'A run is already in progress.'
          : 'Could not start the plan run.',
      );
      setReplanning(false);
    }
  }

  async function onApprove() {
    if (!plan || approveSent.current === plan.id) return;
    approveSent.current = plan.id;
    setLockedId(plan.id);
    setError(null);
    setStatus(null);
    setApproving(true);
    try {
      await post<{ runId: string }>(`/api/projects/${projectId}/plan/${plan.id}/approve`, {});
      setStatus('Plan approved. Generation has started.');
      router.refresh();
    } catch (err) {
      const message = (err as Error).message;
      setError(approveErrorMessage(message));
      // Only a transient failure may be retried; a 404 means this spec can never be approved.
      if (message !== 'not_found') {
        approveSent.current = null;
        setLockedId(null);
      }
    } finally {
      setApproving(false);
    }
  }

  return (
    <div className="flex flex-col gap-4 overflow-y-auto p-4 text-sm">
      <div className="flex items-center gap-2">
        <h2 className="mr-auto font-semibold">Proposed plan</h2>
        <Button variant="outline" size="sm" onClick={onReplan} disabled={replanning || approving}>
          {replanning ? 'Planning…' : spec ? 'Re-plan' : 'Plan'}
        </Button>
      </div>

      <div aria-live="polite" className="flex flex-col gap-1">
        {status && (
          <p role="status" className="text-muted-foreground">
            {status}
          </p>
        )}
        {log.length > 0 && (
          <ol className="text-muted-foreground space-y-1 text-xs">
            {log.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ol>
        )}
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}

      {!plan ? (
        <p className="text-muted-foreground">No plan is waiting for review.</p>
      ) : !spec ? (
        <p role="alert" className="text-destructive">
          The proposed plan does not match the current schema. Re-plan to replace it.
        </p>
      ) : (
        <>
          <section aria-labelledby="plan-sections" className="flex flex-col gap-2">
            <h3 id="plan-sections" className="font-medium">
              Sections ({spec.sections.length})
            </h3>
            <ol className="flex flex-col gap-2">
              {spec.sections.map((s, i) => (
                <li key={i} className="rounded-md border p-2">
                  <p className="font-medium">
                    {i + 1}. {s.component}
                  </p>
                  <pre className="bg-muted mt-1 max-h-48 overflow-auto rounded p-2 text-xs whitespace-pre-wrap">
                    {JSON.stringify(s.props, null, 2)}
                  </pre>
                </li>
              ))}
            </ol>
          </section>

          {rows.length > 0 && (
            <section aria-labelledby="plan-contrast" className="flex flex-col gap-2">
              <h3 id="plan-contrast" className="font-medium">
                Contrast adjustments
              </h3>
              <ul className="flex flex-col gap-2">
                {rows.map((r) => (
                  <li key={r.token} className="flex flex-col gap-1 rounded-md border p-2">
                    <span className="font-mono text-xs">{r.token}</span>
                    <span className="flex flex-wrap items-center gap-2">
                      <Swatch color={r.original} label="Brand colour" />
                      <span aria-hidden>→</span>
                      <Swatch
                        color={r.value}
                        label={r.fallback ? 'Kit default' : 'Adjusted colour'}
                      />
                    </span>
                    <span className="text-muted-foreground text-xs">
                      {r.fallback
                        ? 'No shade of the brand colour passed, so the kit default is used.'
                        : r.ratio
                          ? `Contrast ${r.ratio}`
                          : 'Adjusted for contrast.'}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <Button onClick={onApprove} disabled={approving || replanning || lockedId === plan.id}>
            {approving ? 'Approving…' : 'Approve and generate'}
          </Button>
        </>
      )}
    </div>
  );
}

'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  ArrowRight,
  ChevronDown,
  CircleCheck,
  Dot,
  ListChecks,
  Loader2,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { FigmaImportView } from '@/lib/figma-imports';
import { FigmaMappingReview } from './figma-mapping';
import { approveErrorMessage, type ContrastEvent, contrastRows, parseSpec } from './plan-review';
import { describe, parseRunEvent, post } from './run-client';

export type ProposedPlan = { id: string; spec: unknown; contrast: ContrastEvent[] };

function Swatch({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1 font-mono text-xs">
      <span
        aria-hidden
        className="inline-block size-4 rounded-md border shadow-xs"
        style={{ backgroundColor: color }}
      />
      <span>
        <span className="sr-only">{label} </span>
        {color}
      </span>
    </span>
  );
}

export function PlanPanel({
  projectId,
  plan,
  figmaImport = null,
}: {
  projectId: string;
  plan: ProposedPlan | null;
  /** The Figma import that produced this plan (D29), shown above its sections; approval is unchanged. */
  figmaImport?: FigmaImportView | null;
}) {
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

  const planButton = (
    <Button
      variant={plan ? 'outline' : 'default'}
      size="sm"
      onClick={onReplan}
      disabled={replanning || approving}
    >
      {replanning ? <Loader2 className="animate-spin" /> : plan && <RefreshCw />}
      {replanning ? 'Planning…' : spec ? 'Re-plan' : 'Generate plan'}
    </Button>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col text-sm">
      <div className="flex flex-1 flex-col gap-5 overflow-y-auto p-4">
        <div className="flex items-start gap-3">
          <div className="mr-auto">
            <h2 className="text-base font-semibold">Proposed plan</h2>
            <p className="text-muted-foreground">Review the sections before generating.</p>
          </div>
          {plan && planButton}
        </div>

        <div aria-live="polite" className="flex flex-col gap-2">
          {status && (
            <p className="text-success flex items-center gap-2 font-medium">
              <CircleCheck className="size-4" aria-hidden />
              {status}
            </p>
          )}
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
        </div>
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}

        {!plan ? (
          <div className="animate-enter flex flex-col items-center gap-3 rounded-2xl border border-dashed px-6 py-10 text-center">
            <span className="bg-card text-muted-foreground flex size-10 items-center justify-center rounded-xl border shadow-xs">
              <ListChecks className="size-5" aria-hidden />
            </span>
            <div>
              <p className="font-medium">No plan is waiting for review.</p>
              <p className="text-muted-foreground">Generate one from your brief.</p>
            </div>
            {planButton}
          </div>
        ) : !spec ? (
          <p role="alert" className="text-destructive">
            The proposed plan does not match the current schema. Re-plan to replace it.
          </p>
        ) : (
          <>
            {figmaImport && <FigmaMappingReview projectId={projectId} figmaImport={figmaImport} />}
            <section aria-labelledby="plan-sections" className="flex flex-col gap-2">
              <h3 id="plan-sections" className="text-muted-foreground text-xs font-medium">
                Sections ({spec.sections.length})
              </h3>
              <ol className="flex flex-col gap-2">
                {spec.sections.map((s, i) => (
                  <li key={i} className="bg-card animate-enter rounded-xl border shadow-xs">
                    <details className="group">
                      <summary className="hover:bg-accent/60 focus-visible:ring-ring/50 flex cursor-pointer list-none items-center gap-3 rounded-xl p-3 outline-none focus-visible:ring-[3px] [&::-webkit-details-marker]:hidden">
                        <span className="bg-muted flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium tabular-nums">
                          {i + 1}
                        </span>
                        <span className="mr-auto font-medium">{s.component}</span>
                        <ChevronDown
                          className="text-muted-foreground size-4 transition-transform group-open:rotate-180"
                          aria-hidden
                        />
                      </summary>
                      <pre className="bg-muted mx-3 mb-3 max-h-48 overflow-auto rounded-lg p-2 text-xs whitespace-pre-wrap">
                        {JSON.stringify(s.props, null, 2)}
                      </pre>
                    </details>
                  </li>
                ))}
              </ol>
            </section>

            {rows.length > 0 && (
              <section aria-labelledby="plan-contrast" className="flex flex-col gap-2">
                <h3 id="plan-contrast" className="text-muted-foreground text-xs font-medium">
                  Contrast adjustments
                </h3>
                <ul className="flex flex-col gap-2">
                  {rows.map((r) => (
                    <li
                      key={r.token}
                      className="bg-card flex flex-col gap-1.5 rounded-xl border p-3 shadow-xs"
                    >
                      <span className="font-mono text-xs">{r.token}</span>
                      <span className="flex flex-wrap items-center gap-2">
                        <Swatch color={r.original} label="Brand colour" />
                        <ArrowRight className="text-muted-foreground size-3.5" aria-hidden />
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
          </>
        )}
      </div>

      {plan && spec && (
        <div className="bg-background shrink-0 border-t p-3">
          <Button
            className="w-full"
            onClick={onApprove}
            disabled={approving || replanning || lockedId === plan.id}
          >
            {approving ? <Loader2 className="animate-spin" /> : <Sparkles />}
            {approving ? 'Approving…' : 'Approve and generate'}
          </Button>
        </div>
      )}
    </div>
  );
}

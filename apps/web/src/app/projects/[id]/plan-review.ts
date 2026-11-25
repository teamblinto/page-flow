import { type PageSpec, pageSpecSchema, type RunEvent } from '@page-flow/shared';

export type ContrastEvent = Extract<RunEvent, { type: 'contrast_adjusted' | 'contrast_fallback' }>;
export type ContrastRow = {
  token: string;
  original: string;
  value: string;
  fallback: boolean;
  ratio: string | null;
};

export function parseSpec(plan: unknown): PageSpec | null {
  const r = pageSpecSchema.safeParse(plan);
  return r.success ? r.data : null;
}

export function isContrastEvent(e: RunEvent): e is ContrastEvent {
  return e.type === 'contrast_adjusted' || e.type === 'contrast_fallback';
}

/** Theme tokens whose brand colour was changed for contrast (D19), with the ratio from the plan run's events when known. */
export function contrastRows(spec: PageSpec, events: ContrastEvent[]): ContrastRow[] {
  const byToken = new Map(events.map((e) => [e.token, e]));
  return Object.entries(spec.theme).flatMap(([group, tokens]) =>
    Object.entries(tokens).flatMap(([name, t]) => {
      if (!t.original) return [];
      const token = `${group}.${name}`;
      const e = byToken.get(token);
      return [
        {
          token,
          original: t.original,
          value: t.value,
          fallback: e?.type === 'contrast_fallback',
          ratio:
            e?.type === 'contrast_adjusted'
              ? `${e.ratioBefore.toFixed(2)}:1 → ${e.ratioAfter.toFixed(2)}:1`
              : null,
        },
      ];
    }),
  );
}

export function approveErrorMessage(error: string): string {
  if (error === 'not_found')
    return 'This plan was already approved or replaced. Reload to see the latest plan.';
  if (error === 'run_active') return 'A run is already in progress.';
  return 'Could not approve the plan.';
}

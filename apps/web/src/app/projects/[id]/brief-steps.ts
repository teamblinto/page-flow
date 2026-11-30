import { type BriefForm, type Issue, formToBrief, toIssues } from './brief-form';

type FormKey = Exclude<keyof BriefForm, 'assetIds' | 'logoAssetId'>;

/**
 * The guided brief steps. `keys` are the form fields a step edits; `paths` are the schema
 * issue-path prefixes it owns (they differ only where the form flattens the brief).
 */
export const STEPS: readonly {
  id: string;
  title: string;
  optional: boolean;
  keys: readonly FormKey[];
  paths: readonly string[];
}[] = [
  { id: 'start', title: 'Start', optional: true, keys: [], paths: [] },
  {
    id: 'basics',
    title: 'Basics',
    optional: false,
    keys: ['businessName', 'summary', 'goal'],
    paths: ['businessName', 'summary', 'goal'],
  },
  {
    id: 'audience',
    title: 'Audience & voice',
    optional: true,
    keys: ['audience', 'tone'],
    paths: ['audience', 'tone'],
  },
  {
    id: 'cta',
    title: 'Call to action',
    optional: true,
    keys: ['ctaLabel', 'ctaHref'],
    paths: ['primaryCta'],
  },
  {
    id: 'content',
    title: 'Content',
    optional: true,
    keys: ['keyMessages', 'offerings'],
    paths: ['keyMessages', 'offerings'],
  },
  {
    id: 'proof',
    title: 'Proof & FAQs',
    optional: true,
    keys: ['proof', 'faqs'],
    paths: ['proof', 'faqs'],
  },
  { id: 'brand', title: 'Brand', optional: true, keys: ['colors', 'fonts'], paths: ['brand'] },
  {
    id: 'details',
    title: 'Details',
    optional: true,
    keys: ['constraints', 'openQuestions'],
    paths: ['constraints', 'openQuestions'],
  },
  { id: 'review', title: 'Review', optional: false, keys: [], paths: [] },
];

export const REVIEW_STEP = STEPS.length - 1;

/** Index of the step owning an issue path, or -1 (e.g. form-level or non-editable fields). */
export const stepOfPath = (path: string) =>
  STEPS.findIndex((s) => s.paths.some((p) => path === p || path.startsWith(`${p}.`)));

export const issuesForStep = (issues: Issue[], step: number) =>
  issues.filter((i) => stepOfPath(i.path) === step);

/** First step with an issue; issues no step owns land on Review. -1 when there are none. */
export const firstStepWithIssues = (issues: Issue[]) =>
  issues.length
    ? Math.min(...issues.map((i) => (stepOfPath(i.path) === -1 ? REVIEW_STEP : stepOfPath(i.path))))
    : -1;

/** Validates the whole brief but reports only the issues belonging to `step`. */
export function validateStep(form: BriefForm, step: number): Issue[] {
  const brief = formToBrief(form);
  return brief.success ? [] : issuesForStep(toIssues(brief.error.issues), step);
}

/** Replaces one step's issues in the list, leaving the other steps' issues alone. */
export const replaceStepIssues = (issues: Issue[], step: number, next: Issue[]) => [
  ...issues.filter((i) => stepOfPath(i.path) !== step),
  ...next,
];

const filled = (v: BriefForm[FormKey]) => (typeof v === 'string' ? v.trim() !== '' : v.length > 0);

export const stepHasData = (form: BriefForm, step: number) =>
  STEPS[step]?.keys.some((k) => filled(form[k])) ?? false;

const HEX = /^#[0-9a-f]{6}$/i;
/** Valid #rrggbb lines of the colours field, for live swatches. */
export const colorSwatches = (colors: string) =>
  colors
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => HEX.test(l));

/** Plain-language version of a schema message; unknown messages pass through unchanged. */
export function friendlyMessage(message: string) {
  if (/^Too small: expected string to have >=1 characters?/.test(message))
    return 'This is required.';
  const max = /^Too big: expected (?:string|array) to have <=(\d+) (characters|items)/.exec(
    message,
  );
  if (max) return `Keep this to ${max[1]} ${max[2]} or fewer.`;
  if (message.startsWith('Invalid string: must match pattern')) return 'Check the format.';
  return message;
}

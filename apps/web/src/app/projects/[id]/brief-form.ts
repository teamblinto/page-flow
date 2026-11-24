import {
  type IntakeRunInput,
  type PageBrief,
  PAGE_BRIEF_SCHEMA_VERSION,
  intakeRunInputSchema,
  pageBriefSchema,
} from '@page-flow/shared';

export const PROOF_KINDS = pageBriefSchema.shape.proof.unwrap().element.shape.kind.options;
type ProofKind = (typeof PROOF_KINDS)[number];

/** Editable form state: string lists are one entry per line, empty strings mean "not set". */
export type BriefForm = {
  businessName: string;
  summary: string;
  goal: string;
  audience: string;
  tone: string;
  ctaLabel: string;
  ctaHref: string;
  keyMessages: string;
  constraints: string;
  openQuestions: string;
  colors: string;
  fonts: string;
  offerings: { name: string; description: string }[];
  proof: { kind: ProofKind; text: string; attribution: string }[];
  faqs: { question: string; answer: string }[];
  // Not editable here, but carried through so a save does not drop them.
  assetIds: string[];
  logoAssetId: string;
};

export const emptyForm = (): BriefForm => ({
  businessName: '',
  summary: '',
  goal: '',
  audience: '',
  tone: '',
  ctaLabel: '',
  ctaHref: '',
  keyMessages: '',
  constraints: '',
  openQuestions: '',
  colors: '',
  fonts: '',
  offerings: [],
  proof: [],
  faqs: [],
  assetIds: [],
  logoAssetId: '',
});

export function toForm(b: PageBrief | null): BriefForm {
  if (!b) return emptyForm();
  return {
    businessName: b.businessName,
    summary: b.summary,
    goal: b.goal,
    audience: b.audience ?? '',
    tone: b.tone ?? '',
    ctaLabel: b.primaryCta?.label ?? '',
    ctaHref: b.primaryCta?.href ?? '',
    keyMessages: b.keyMessages.join('\n'),
    constraints: b.constraints.join('\n'),
    openQuestions: b.openQuestions.join('\n'),
    colors: b.brand?.colors.join('\n') ?? '',
    fonts: b.brand?.fonts.join('\n') ?? '',
    offerings: b.offerings.map((o) => ({ ...o })),
    proof: b.proof.map((p) => ({ ...p, attribution: p.attribution ?? '' })),
    faqs: b.faqs.map((f) => ({ ...f })),
    assetIds: [...b.assetIds],
    logoAssetId: b.brand?.logoAssetId ?? '',
  };
}

const lines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
const opt = (s: string) => (s.trim() ? s : undefined);
const blank = (o: object) => Object.values(o).every((v) => typeof v === 'string' && !v.trim());

/** Builds the brief from the form and validates it with the same schema the server uses. */
export function formToBrief(f: BriefForm) {
  const colors = lines(f.colors);
  const fonts = lines(f.fonts);
  return pageBriefSchema.safeParse({
    schemaVersion: PAGE_BRIEF_SCHEMA_VERSION,
    businessName: f.businessName,
    summary: f.summary,
    goal: f.goal,
    audience: opt(f.audience),
    tone: opt(f.tone),
    primaryCta:
      f.ctaLabel.trim() || f.ctaHref.trim()
        ? { label: f.ctaLabel, href: opt(f.ctaHref)?.trim() }
        : undefined,
    keyMessages: lines(f.keyMessages),
    offerings: f.offerings.filter((o) => !blank(o)),
    proof: f.proof
      .filter((p) => p.text.trim() || p.attribution.trim())
      .map((p) => ({ ...p, attribution: opt(p.attribution) })),
    faqs: f.faqs.filter((q) => !blank(q)),
    constraints: lines(f.constraints),
    openQuestions: lines(f.openQuestions),
    assetIds: f.assetIds,
    brand:
      colors.length || fonts.length || f.logoAssetId
        ? { colors, fonts, logoAssetId: opt(f.logoAssetId) }
        : undefined,
  });
}

export type Issue = { path: string; message: string };

export const toIssues = (issues: readonly { path: PropertyKey[]; message: string }[]): Issue[] =>
  issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message }));

/** Messages for a field and anything nested under it, joined for display. */
export const issueFor = (issues: Issue[], path: string) =>
  issues
    .filter((i) => i.path === path || i.path.startsWith(`${path}.`))
    .map((i) => i.message)
    .join(' ') || undefined;

export function buildIntakeInput(text: string, assetIds: string[]) {
  const input: IntakeRunInput = {};
  if (text.trim()) input.text = text.trim();
  if (assetIds.length) input.assetIds = assetIds;
  return intakeRunInputSchema.safeParse(input);
}

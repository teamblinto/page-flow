import { type FigmaMapping, figmaImportRunInputSchema, parseFigmaUrl } from '@page-flow/shared';

/** `null` while `GET /api/me/figma-token` has not answered. */
export type Connected = boolean | null;

export type ImportForm = { url: string; tokensText: string };

export type ImportFormState = {
  urlError: string | null;
  tokensError: string | null;
  /** Why the form cannot be sent yet, for the disabled button; null when it can. */
  blocked: 'checking' | 'not_connected' | 'running' | 'empty' | 'invalid' | null;
  /** The `POST .../runs` body, only when the form is valid. */
  body: { kind: 'figma_import'; url: string; tokens?: unknown } | null;
};

const tokensSchema = figmaImportRunInputSchema.shape.tokens;

/** The same checks the server runs, so most mistakes never leave the page. */
export function importFormState(
  form: ImportForm,
  { connected, running }: { connected: Connected; running: boolean },
): ImportFormState {
  const url = form.url.trim();
  const urlError =
    url && !parseFigmaUrl(url)
      ? 'Paste the link to a frame in a Figma design file: figma.com/design/… with node-id in it.'
      : null;

  let tokens: unknown;
  let tokensError: string | null = null;
  const text = form.tokensText.trim();
  if (text) {
    try {
      tokens = JSON.parse(text);
      if (!tokensSchema.safeParse(tokens).success)
        tokensError =
          'The token export must be an object of groups of names and values, like the kit’s tokens.json, and under 64 KB.';
    } catch {
      tokensError = 'The token export is not valid JSON.';
    }
  }

  const blocked =
    connected === null
      ? 'checking'
      : !connected
        ? 'not_connected'
        : running
          ? 'running'
          : !url
            ? 'empty'
            : urlError || tokensError
              ? 'invalid'
              : null;
  return {
    urlError,
    tokensError,
    blocked,
    body: blocked
      ? null
      : { kind: 'figma_import', url, ...(tokens === undefined ? {} : { tokens }) },
  };
}

const MESSAGES: Record<string, string> = {
  invalid_figma_url: 'That is not a link to a frame in a Figma design file.',
  figma_not_connected: 'Connect your Figma account in Settings first.',
  run_active: 'A run is already in progress.',
  invalid_request: 'The token export does not have the expected shape.',
  unauthorized: 'Your session has expired. Sign in again.',
};

export const importErrorMessage = (code: string): string =>
  MESSAGES[code] ?? 'Could not start the import.';

export const CUSTOM_LABEL = 'Custom (built after generate)';

export type MappingRow = {
  key: string;
  /** 1-based position on the page. */
  n: number;
  /** The Figma layer name: untrusted, rendered as text only. */
  name: string;
  target: string;
  custom: boolean;
};

/** Mapping review rows in page order; a nameless layer is labelled by its position. */
export function mappingRows(mapping: FigmaMapping): MappingRow[] {
  return [...mapping.sections]
    .sort((a, b) => a.index - b.index)
    .map((s) => ({
      key: `${s.index}-${s.nodeId}`,
      n: s.index + 1,
      name: s.name.trim() || `Section ${s.index + 1}`,
      target: s.target.kind === 'kit' ? s.target.component : CUSTOM_LABEL,
      custom: s.target.kind === 'custom',
    }));
}

/** What the review says about the custom sections (D29g), or null when there are none. */
export function customNote(
  rows: MappingRow[],
  customRunId: string | null,
): { tone: 'pending' | 'started'; text: string } | null {
  const n = rows.filter((r) => r.custom).length;
  if (!n) return null;
  const sections = n === 1 ? '1 custom section' : `${n} custom sections`;
  return customRunId
    ? { tone: 'started', text: `A follow-up edit is building the ${sections}.` }
    : {
        tone: 'pending',
        text: `After you approve, generate builds the kit sections; a follow-up edit then builds the ${sections}.`,
      };
}

/** The frame render through the authenticated content route, or null when the import has none. */
export const thumbnailUrl = (projectId: string, renderAssetId: string | null): string | null =>
  renderAssetId ? `/api/projects/${projectId}/assets/${renderAssetId}/content` : null;

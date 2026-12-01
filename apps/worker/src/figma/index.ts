// The seam between the Figma fetch (P14.2, L2) and the import run (P14.3, L3). L2 replaces the body of
// fetchFigmaDesign and keeps these signatures; L3 calls it and mocks this module in its tests.
import type { FigmaDesign, FigmaUrl } from '@page-flow/shared';
import type { Ctx } from '../jobs/run.js';

/**
 * Codes a fetch failure can carry. Each maps to one fixed user-facing message (`FIGMA_FETCH_MESSAGES`), so neither
 * the token, a Figma response body nor design content can reach an error, a log line or a run event.
 */
export const FIGMA_FETCH_ERROR_CODES = [
  'no_token', // the run creator has no saved Figma token
  'token_unreadable', // the saved token could not be decrypted
  'unauthorized', // Figma answered 401/403 to the token
  'not_found', // the file or node does not exist or the token cannot see it
  'rate_limited', // 429 after the allowed retries, or a Retry-After above the cap
  'timeout', // a request or the whole import passed its time cap
  'too_large', // a body, image, image count, node count/depth or section count passed its cap
  'invalid_response', // an answer failed its Zod schema, or a download URL was not allowed
  'image_failed', // an image could not be downloaded or processed
  'unavailable', // any other non-2xx or network failure
] as const;
export type FigmaFetchErrorCode = (typeof FIGMA_FETCH_ERROR_CODES)[number];

export const FIGMA_FETCH_MESSAGES: Record<FigmaFetchErrorCode, string> = {
  no_token: 'Connect Figma first: add your Figma access token in Settings.',
  token_unreadable: 'Your saved Figma token could not be read. Save it again in Settings.',
  unauthorized: 'Figma refused your token. Check it in Settings and that it can open this file.',
  not_found: 'Figma could not find that file or frame, or your token cannot open it.',
  rate_limited: 'Figma is rate-limiting requests. Try again in a few minutes.',
  timeout: 'Figma took too long to answer. Try again.',
  too_large: 'This frame is too large to import. Pick a frame with at most 8 top-level sections.',
  invalid_response: 'Figma sent an answer the importer cannot read.',
  image_failed: 'An image from the frame could not be imported.',
  unavailable: 'Figma is not reachable right now. Try again later.',
};

/** Its message is always `FIGMA_FETCH_MESSAGES[code]`; safe for run events and logs. */
export class FigmaFetchError extends Error {
  override readonly name = 'FigmaFetchError';
  constructor(readonly code: FigmaFetchErrorCode) {
    super(FIGMA_FETCH_MESSAGES[code]);
  }
}

/** A Figma image that became a `ready` `figma` asset (D29e); the page references it as `/assets/<processedHash>.<ext>`. */
export type FigmaImageAsset = { assetId: string; processedHash: string; ext: string };

export type FetchFigmaDesignResult = {
  design: FigmaDesign;
  /** The frame render, a `ready` `figma` asset: the import's thumbnail and the outline call's image. */
  render: FigmaImageAsset;
  /** Image fills by Figma image ref (the keys of `design.images` with role `fill`); a ref that failed is absent. */
  images: Record<string, FigmaImageAsset>;
};

/**
 * Fetches a frame with the run creator's own Figma token (decrypted here, at the moment of use) and returns the
 * normalised design. Worker only. Throws `FigmaFetchError` and nothing else that carries text.
 */
export async function fetchFigmaDesign(
  _ctx: Ctx,
  _opts: {
    projectId: string;
    /** runs.created_by: whose token is used. */
    userId: string;
    url: FigmaUrl;
    /** Names the per-job image folder `${WORKSPACES_DIR}/.figma/<jobId>/`. */
    jobId: string;
    signal: AbortSignal;
  },
): Promise<FetchFigmaDesignResult> {
  throw new FigmaFetchError('unavailable'); // replaced in P14.2
}

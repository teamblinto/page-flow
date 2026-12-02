// Fetch failure codes with fixed messages, apart from index.ts so the client and downloads can throw them without
// an import cycle.
/**
 * Codes a fetch failure can carry. Each maps to one fixed user-facing message (`FIGMA_FETCH_MESSAGES`), so neither
 * the token, a Figma response body nor design content can reach an error, a log line or a run event.
 */
export const FIGMA_FETCH_ERROR_CODES = [
  'no_token', // the run creator has no saved Figma token
  'token_unreadable', // the saved token could not be decrypted
  'unauthorized', // Figma answered 401/403 to the token
  'not_found', // the file or node does not exist or the token cannot see it
  'rate_limited', // 429 after the allowed retries
  'quota_exhausted', // 429 whose Retry-After is above the cap: the seat's monthly API quota is used up
  'not_a_frame', // the link points at a page (CANVAS), not a frame
  'timeout', // a request or the whole import passed its time cap
  'too_large', // a body, an image, or the node count/depth passed its cap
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
  quota_exhausted:
    "Figma's API limit for your seat is used up. It resets later, or a Dev/Full seat raises it.",
  not_a_frame: 'Select a single frame, not a page.',
  timeout: 'Figma took too long to answer. Try again.',
  too_large: 'This frame is too large to import. Pick a smaller frame.',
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

// The seam between the Figma fetch (P14.2, L2) and the import run (P14.3, L3): the run calls fetchFigmaDesign and
// mocks this module in its tests. The work is in fetch.ts; errors.ts holds the fixed-text error codes.
import {
  getFigmaCache,
  insertFigmaAsset,
  putFigmaCache,
  readEncryptedProviderKey,
} from '@page-flow/db';
import {
  FIGMA_LIMITS,
  PROVIDER_KEY_VERSION,
  type FigmaDesign,
  type FigmaUrl,
} from '@page-flow/shared';
import { env } from '../env.js';
import type { Ctx } from '../jobs/run.js';
import { abortableSleep } from './client.js';
import { fetchFigmaDesignWith, type FigmaDeps } from './fetch.js';

export {
  FIGMA_FETCH_ERROR_CODES,
  FIGMA_FETCH_MESSAGES,
  FigmaFetchError,
  type FigmaFetchErrorCode,
} from './errors.js';

/** A Figma image that became a `ready` `figma` asset (D29e); the page references it as `/assets/<processedHash>.<ext>`. */
export type FigmaImageAsset = { assetId: string; processedHash: string; ext: string };

export type FetchFigmaDesignResult = {
  design: FigmaDesign;
  /** The frame render, a `ready` `figma` asset: the import's thumbnail and the outline call's image. Null when Figma
   * made none or it could not be downloaded; the import goes on without it. */
  render: FigmaImageAsset | null;
  /** Image fills by Figma image ref (the keys of `design.images` with role `fill`); a ref that failed is absent. */
  images: Record<string, FigmaImageAsset>;
  /** Each section translated to a TSX module by codegen.ts, by section index; a section that failed is absent. */
  codes?: Record<number, string>;
};

/**
 * Fetches a frame with the run creator's own Figma token (decrypted here, at the moment of use) and returns the
 * normalised design. Worker only. Throws `FigmaFetchError` and nothing else that carries text.
 */
export async function fetchFigmaDesign(
  ctx: Ctx,
  opts: {
    projectId: string;
    /** runs.created_by: whose token is used. */
    userId: string;
    url: FigmaUrl;
    /** Names the per-job image folder `${WORKSPACES_DIR}/.figma/<jobId>/`. */
    jobId: string;
    signal: AbortSignal;
  },
): Promise<FetchFigmaDesignResult> {
  return fetchFigmaDesignWith(ctx.log, opts, figmaDeps(ctx));
}

/** `PROCESS_TIMEOUT_MS` of jobs/asset-process.ts, which is not imported here (see processImage below). */
export const FIGMA_PROCESS_TIMEOUT_MS = 2 * 60_000;

/**
 * The production dependencies: global fetch, the project-scoped cache, the BYOK key ring, `insertFigmaAsset` and
 * the intake image processing.
 */
export function figmaDeps(ctx: Pick<Ctx, 'db'>): FigmaDeps {
  return {
    fetch: (input, init) => fetch(input, init),
    sleep: abortableSleep,
    limits: { ...FIGMA_LIMITS },
    readUserKey: (userId, provider) => readEncryptedProviderKey(ctx.db, userId, provider),
    ring: { [PROVIDER_KEY_VERSION]: env.PROVIDER_KEY_SECRET },
    cache: {
      get: (key) => getFigmaCache(ctx.db, key),
      put: (key, body) => putFigmaCache(ctx.db, key, body),
    },
    insertAsset: (input) => insertFigmaAsset(ctx.db, input),
    // Loaded on use: asset-process pulls in the Docker client, which is built from env on load, and every module
    // that imports jobs/run.ts (tests included) would otherwise load it through this one.
    processImage: async (projectId, hostSource, timeoutMs) =>
      (await import('../jobs/asset-process.js')).processImage(projectId, hostSource, timeoutMs),
    processTimeoutMs: FIGMA_PROCESS_TIMEOUT_MS,
    now: Date.now,
    workspacesDir: env.WORKSPACES_DIR,
    workspacesHostDir: env.WORKSPACES_HOST_DIR,
  };
}

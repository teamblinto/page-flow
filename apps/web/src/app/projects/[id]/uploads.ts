export const UPLOAD_POLL_MS = 2_000;
export const UPLOAD_TIMEOUT_MS = 60_000;

/** An upload not yet in the `ready` list; `since` is when it was uploaded or last retried. */
export type PendingUpload = { id: string; filename: string; since: number; timedOut?: boolean };

/** Drops uploads that are now ready and marks those past the deadline as timed out. */
export function reconcileUploads(
  pending: PendingUpload[],
  readyIds: ReadonlySet<string>,
  now: number,
): PendingUpload[] {
  return pending
    .filter((p) => !readyIds.has(p.id))
    .map((p) => (!p.timedOut && now - p.since >= UPLOAD_TIMEOUT_MS ? { ...p, timedOut: true } : p));
}

export const isPolling = (pending: PendingUpload[]) => pending.some((p) => !p.timedOut);

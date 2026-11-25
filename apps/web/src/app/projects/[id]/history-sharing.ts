/** Versioned preview host `<slug>--v<n>.preview.<domain>`, the form parsePreviewHost accepts. */
export function versionPreviewUrl(slug: string, n: number, rootDomain: string): string {
  return `https://${slug}--v${n}.preview.${rootDomain}/`;
}

export function previewUrl(slug: string, rootDomain: string): string {
  return `https://${slug}.preview.${rootDomain}/`;
}

/** Choices for a share link's lifetime; the API accepts 1–30 days. */
export const EXPIRY_OPTIONS = [
  { days: 1, label: '1 day' },
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' },
] as const;

const MESSAGES: Record<string, string> = {
  project_busy: 'The project is busy with a run or another restore. Try again when it finishes.',
  restore_assets_missing:
    'This version uses uploads that no longer exist, so it cannot be restored.',
  not_found: 'Not found. It may have been removed or revoked already.',
  invalid_request: 'The request was not valid.',
  unauthorized: 'Your session has expired. Sign in again.',
};

/** A readable message for an API error code (the `error` field of the JSON body). */
export function errorMessage(code: string): string {
  return MESSAGES[code] ?? `Something went wrong (${code}).`;
}

/** JSON request to a project API route; throws an Error whose message is the API error code. */
export async function send<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `http_${res.status}`);
  return data;
}

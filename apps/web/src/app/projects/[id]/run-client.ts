import { type RunEvent, runEventSchema } from '@page-flow/shared';

/** One SSE message as a run event, or null if it is not valid JSON or not a known event. */
export function parseRunEvent(data: string): RunEvent | null {
  try {
    const r = runEventSchema.safeParse(JSON.parse(data));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

export async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

export function describe(e: RunEvent): string | null {
  switch (e.type) {
    case 'status':
      return `Status: ${e.status}`;
    case 'tool_call':
      return `Tool: ${e.name}`;
    case 'tool_result':
      return e.isError ? 'Tool failed' : null;
    case 'file_diff':
      return `Changed ${e.path}`;
    case 'check_result':
      return e.ok ? 'Checks passed' : `Checks failed: ${e.errors.join('; ')}`;
    case 'version_created':
      return `Version ${e.number} saved`;
    case 'contrast_adjusted':
      return `Contrast: ${e.token} ${e.original} → ${e.adjusted} (${e.ratioBefore.toFixed(2)}:1 → ${e.ratioAfter.toFixed(2)}:1)`;
    case 'contrast_fallback':
      return `Contrast: ${e.token} ${e.original} replaced by kit default ${e.fallback}`;
    case 'key_source':
      return e.source === 'user'
        ? `Using your ${e.provider} key`
        : `Using the server ${e.provider} key`;
    case 'figma_section_mapped':
      return `Section ${e.index + 1} → ${e.target === 'custom' ? 'custom section' : e.target}`;
    case 'error':
      return `Error: ${e.message}`;
    default:
      return null;
  }
}

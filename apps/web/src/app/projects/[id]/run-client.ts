import type { RunEvent } from '@page-flow/shared';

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
    case 'error':
      return `Error: ${e.message}`;
    default:
      return null;
  }
}

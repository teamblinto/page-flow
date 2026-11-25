import { afterEach, describe, expect, it, vi } from 'vitest';
import { parsePreviewHost } from '@page-flow/shared';
import {
  EXPIRY_OPTIONS,
  errorMessage,
  previewUrl,
  send,
  versionPreviewUrl,
} from './history-sharing';

describe('preview links', () => {
  it('builds the versioned host that the preview proxy parses', () => {
    const url = new URL(versionPreviewUrl('acme-lp', 42, 'example.com'));
    expect(url.href).toBe('https://acme-lp--v42.preview.example.com/');
    expect(parsePreviewHost(url.host, 'example.com')).toEqual({
      kind: 'preview',
      slug: 'acme-lp',
      version: 42,
    });
  });

  it('builds the latest preview host', () => {
    expect(previewUrl('acme', 'example.com')).toBe('https://acme.preview.example.com/');
  });
});

describe('errorMessage', () => {
  it('maps project_busy to a readable message', () => {
    expect(errorMessage('project_busy')).toMatch(/busy/);
  });
  it('falls back to the code', () => {
    expect(errorMessage('weird')).toContain('weird');
  });
});

describe('EXPIRY_OPTIONS', () => {
  it('stays inside the API range of 1–30 days', () => {
    for (const o of EXPIRY_OPTIONS) expect(o.days >= 1 && o.days <= 30).toBe(true);
  });
});

describe('send', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('throws the API error code', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: 'project_busy' }, { status: 409 })),
    );
    await expect(send('POST', '/x', {})).rejects.toThrow('project_busy');
  });

  it('returns undefined on 204 and sends a JSON body', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    await expect(send('DELETE', '/x', { id: 'a' })).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledWith('/x', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: '{"id":"a"}',
    });
  });
});

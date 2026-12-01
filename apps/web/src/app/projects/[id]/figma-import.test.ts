import type { FigmaMapping } from '@page-flow/shared';
import { describe, expect, it } from 'vitest';
import {
  CUSTOM_LABEL,
  customNote,
  importErrorMessage,
  importFormState,
  mappingRows,
  thumbnailUrl,
} from './figma-import';

const URL_OK = 'https://www.figma.com/design/AbCdEfGhIj1234/Landing?node-id=12-34';
const ready = { connected: true, running: false };

describe('importFormState', () => {
  it('builds the run body from a valid URL, without tokens when none are pasted', () => {
    const s = importFormState({ url: `  ${URL_OK} `, tokensText: '  ' }, ready);
    expect(s).toEqual({
      urlError: null,
      tokensError: null,
      blocked: null,
      body: { kind: 'figma_import', url: URL_OK },
    });
  });

  it('includes a parsed token export', () => {
    const tokens = { color: { primary: '#123456' } };
    const s = importFormState({ url: URL_OK, tokensText: JSON.stringify(tokens) }, ready);
    expect(s.body).toEqual({ kind: 'figma_import', url: URL_OK, tokens });
  });

  it.each([
    'https://evil.com/design/AbCdEfGhIj1234/Landing?node-id=12-34',
    'https://figma.com.evil.com/design/AbCdEfGhIj1234/Landing?node-id=12-34',
    'http://www.figma.com/design/AbCdEfGhIj1234/Landing?node-id=12-34',
    'https://www.figma.com/board/AbCdEfGhIj1234/Landing?node-id=12-34',
    'https://www.figma.com/design/AbCdEfGhIj1234/Landing',
  ])('refuses %s before sending', (url) => {
    const s = importFormState({ url, tokensText: '' }, ready);
    expect(s.urlError).toMatch(/Figma design file/);
    expect(s.blocked).toBe('invalid');
    expect(s.body).toBeNull();
  });

  it.each([
    ['not JSON', '{color:', /not valid JSON/],
    ['the wrong shape', '{"color":"red"}', /groups of names and values/],
    ['over the cap', JSON.stringify({ c: { big: 'x'.repeat(70_000) } }), /64 KB/],
  ])('refuses a token export that is %s', (_, tokensText, message) => {
    const s = importFormState({ url: URL_OK, tokensText }, ready);
    expect(s.tokensError).toMatch(message);
    expect(s.body).toBeNull();
  });

  it('is blocked while checking, when not connected, while running and when empty', () => {
    const form = { url: URL_OK, tokensText: '' };
    expect(importFormState(form, { connected: null, running: false }).blocked).toBe('checking');
    expect(importFormState(form, { connected: false, running: false }).blocked).toBe(
      'not_connected',
    );
    expect(importFormState(form, { connected: true, running: true }).blocked).toBe('running');
    const empty = importFormState({ url: '', tokensText: '' }, ready);
    expect(empty).toMatchObject({ blocked: 'empty', urlError: null, body: null });
  });

  it('maps API codes to messages and never shows a raw code', () => {
    for (const code of ['invalid_figma_url', 'figma_not_connected', 'run_active', 'weird']) {
      expect(importErrorMessage(code)).not.toContain(code);
    }
    expect(importErrorMessage('figma_not_connected')).toMatch(/Settings/);
  });
});

describe('mapping view model', () => {
  const mapping: FigmaMapping = {
    sections: [
      { index: 2, nodeId: '1:5', name: '<img src=x onerror=alert(1)>', target: { kind: 'custom' } },
      { index: 0, nodeId: '1:3', name: 'Hero', target: { kind: 'kit', component: 'Hero' } },
      { index: 1, nodeId: '1:4', name: '  ', target: { kind: 'kit', component: 'FeatureGrid' } },
    ],
  };

  it('lists sections in page order with their kit component or the custom label', () => {
    expect(mappingRows(mapping)).toEqual([
      { key: '0-1:3', n: 1, name: 'Hero', target: 'Hero', custom: false },
      { key: '1-1:4', n: 2, name: 'Section 2', target: 'FeatureGrid', custom: false },
      // Kept verbatim: React renders it as text.
      {
        key: '2-1:5',
        n: 3,
        name: '<img src=x onerror=alert(1)>',
        target: CUSTOM_LABEL,
        custom: true,
      },
    ]);
  });

  it('says a follow-up edit builds the custom sections, and when it has started', () => {
    const rows = mappingRows(mapping);
    expect(customNote(rows, null)).toEqual({
      tone: 'pending',
      text: expect.stringMatching(/follow-up edit then builds the 1 custom section\.$/),
    });
    expect(customNote(rows, 'run-1')).toEqual({
      tone: 'started',
      text: 'A follow-up edit is building the 1 custom section.',
    });
    expect(customNote(rows.slice(0, 2), null)).toBeNull();
  });

  it('points the thumbnail at the authenticated content route', () => {
    expect(thumbnailUrl('p1', 'a1')).toBe('/api/projects/p1/assets/a1/content');
    expect(thumbnailUrl('p1', null)).toBeNull();
  });
});

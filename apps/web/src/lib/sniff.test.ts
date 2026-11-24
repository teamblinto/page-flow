import { describe, expect, it } from 'vitest';
import { sniff } from './sniff';

describe('sniff', () => {
  it('detects allowed types by magic bytes', () => {
    expect(sniff(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))?.ext).toBe(
      'png',
    );
    expect(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))?.ext).toBe('jpg');
    expect(sniff(Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1'))?.ext).toBe('webp');
    expect(sniff(Buffer.from('GIF89a', 'latin1'))?.ext).toBe('gif');
    expect(sniff(Buffer.from('%PDF-1.7', 'latin1'))?.ext).toBe('pdf');
    expect(
      sniff(
        Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('word/document.xml')]),
      )?.ext,
    ).toBe('docx');
  });

  it('detects SVG, with or without a prolog, for rasterising', () => {
    expect(sniff(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))?.mime).toBe(
      'image/svg+xml',
    );
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const prolog = Buffer.from('<?xml version="1.0"?>\n<!-- x -->\n<!DOCTYPE svg>\n<svg/>');
    expect(sniff(Buffer.concat([bom, prolog]))?.ext).toBe('svg');
  });

  it('does not backtrack exponentially on repeated comments', () => {
    for (const tail of ['<html>', '<svg>']) {
      const input = Buffer.from(`${'<!---->'.repeat(500)}${tail}`);
      const start = performance.now();
      const type = sniff(input);
      expect(performance.now() - start).toBeLessThan(50);
      expect(type?.ext ?? null).toBe(tail === '<svg>' ? 'svg' : null);
    }
    const doctype = Buffer.from(`<!DOCTYPE svg [${'<!ENTITY a "b">'.repeat(200)}]><svg>`);
    expect(sniff(doctype)?.ext).toBe('svg');
  });

  it('never types a PNG with an appended HTML payload as text/html', () => {
    const polyglot = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('<html><script>alert(1)</script></html>'),
    ]);
    expect(sniff(polyglot)).toEqual({ ext: 'png', mime: 'image/png' });
  });

  it('rejects html, svg-in-html, other types, plain zips and empty input', () => {
    expect(sniff(Buffer.from('<html>'))).toBeNull();
    expect(sniff(Buffer.from('<html><svg></svg></html>'))).toBeNull();
    expect(sniff(Buffer.from('<svgx>'))).toBeNull();
    expect(sniff(Buffer.from('II*\0'))).toBeNull(); // TIFF
    expect(sniff(Buffer.from('MZ\x90\0'))).toBeNull(); // Windows executable
    expect(sniff(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]))).toBeNull();
    expect(sniff(Buffer.alloc(0))).toBeNull();
  });
});

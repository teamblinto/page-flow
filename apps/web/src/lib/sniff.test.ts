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

  it('rejects svg, html, plain zips and empty input', () => {
    expect(sniff(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniff(Buffer.from('<html>'))).toBeNull();
    expect(sniff(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]))).toBeNull();
    expect(sniff(Buffer.alloc(0))).toBeNull();
  });
});

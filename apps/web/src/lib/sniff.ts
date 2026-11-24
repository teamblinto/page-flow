const has = (b: Buffer, sig: number[] | string, offset = 0) => {
  const s = typeof sig === 'string' ? Buffer.from(sig, 'latin1') : Buffer.from(sig);
  return b.subarray(offset, offset + s.length).equals(s);
};

/** Type from magic bytes only; the claimed content type is ignored. SVG is not accepted yet. */
export function sniff(b: Buffer): { ext: string; mime: string } | null {
  if (has(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return { ext: 'png', mime: 'image/png' };
  if (has(b, [0xff, 0xd8, 0xff])) return { ext: 'jpg', mime: 'image/jpeg' };
  if (has(b, 'RIFF') && has(b, 'WEBP', 8)) return { ext: 'webp', mime: 'image/webp' };
  if (has(b, 'GIF87a') || has(b, 'GIF89a')) return { ext: 'gif', mime: 'image/gif' };
  if (has(b, '%PDF-')) return { ext: 'pdf', mime: 'application/pdf' };
  // Zip entry names are stored uncompressed, so a docx always contains this path in its bytes.
  if (has(b, [0x50, 0x4b, 0x03, 0x04]) && b.includes('word/document.xml')) {
    return {
      ext: 'docx',
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    };
  }
  return null;
}

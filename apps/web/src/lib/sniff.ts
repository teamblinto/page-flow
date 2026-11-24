const has = (b: Buffer, sig: number[] | string, offset = 0) => {
  const s = typeof sig === 'string' ? Buffer.from(sig, 'latin1') : Buffer.from(sig);
  return b.subarray(offset, offset + s.length).equals(s);
};

// Optional BOM (\s matches it), XML declaration, comments and doctype, then the <svg> root element.
const SVG_START =
  /^\s*(<\?xml[^>]*>\s*)?(<!--(?:(?!-->)[\s\S])*-->\s*|<!DOCTYPE[^>[]*(\[[^\]]*\])?\s*>\s*)*<svg[\s/>]/i;

/**
 * Type from magic bytes only; the claimed content type and file name are ignored.
 * SVG is accepted only as an upload to rasterise: the raw bytes are never served (D15).
 */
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
  // Prefix capped so the regex never sees a large input.
  if (SVG_START.test(b.subarray(0, 4096).toString('utf8')))
    return { ext: 'svg', mime: 'image/svg+xml' };
  return null;
}

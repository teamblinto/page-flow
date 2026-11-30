/** Derives a preview slug from a project name: lowercase a-z0-9, single hyphens, max 40. */
export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // drop accents so "é" becomes "e", not a hyphen
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-+|-+$/g, '');
}

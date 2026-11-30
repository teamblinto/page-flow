import { hashToken } from '@page-flow/shared';
import { projects, shareLinks, type Db } from '@page-flow/db';
import { and, eq, gt, isNull } from 'drizzle-orm';

const TTL_MS = 30_000;
const UUID_RE = /^[0-9a-f-]{36}$/i;
const CACHE_MAX = 1000; // keys come from Host headers and cookies, so cap the map against junk floods

/** ~30 s memo per key, keeping DB load tiny. Visibility changes apply within TTL_MS. */
function cached<T>(load: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const cache = new Map<string, { value: T; at: number }>();
  return async (key) => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
    const value = await load(key);
    if (cache.size >= CACHE_MAX) cache.clear();
    cache.set(key, { value, at: Date.now() });
    return value;
  };
}

const active = (now: Date) => and(isNull(shareLinks.revokedAt), gt(shareLinks.expiresAt, now));

export function createLookups(db: Db) {
  const findProject = cached(async (slug) => {
    const [row] = await db
      .select({ id: projects.id, previewPublic: projects.previewPublic })
      .from(projects)
      .where(eq(projects.slug, slug))
      .limit(1);
    return row ?? null;
  });

  // Not memoised: a revoked share link must stop working at once (P8.2). One primary-key lookup per request.
  async function shareLinkActive(linkId: string) {
    if (!UUID_RE.test(linkId)) return false;
    const [row] = await db
      .select({ id: shareLinks.id })
      .from(shareLinks)
      .where(and(eq(shareLinks.id, linkId), active(new Date())))
      .limit(1);
    return row !== undefined;
  }

  async function findShareLink(slug: string, token: string) {
    const [row] = await db
      .select({ id: shareLinks.id, expiresAt: shareLinks.expiresAt })
      .from(shareLinks)
      .innerJoin(projects, eq(projects.id, shareLinks.projectId))
      .where(
        and(
          eq(shareLinks.tokenHash, hashToken(token)),
          eq(projects.slug, slug),
          active(new Date()),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  return { findProject, findShareLink, shareLinkActive };
}

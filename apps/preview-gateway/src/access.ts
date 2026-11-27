import {
  PREVIEW_COOKIE,
  PREVIEW_TOKEN_PARAM,
  SHARE_TOKEN_PARAM,
  signPreviewToken,
  verifyPreviewToken,
  type PreviewTokenPayload,
} from '@page-flow/shared';

export const COOKIE_MAX_AGE_SEC = 12 * 60 * 60;
const SHARE_SUB_PREFIX = 'share:';

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name || name in out) continue; // first wins, like browsers send most-specific first
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

/** Removes our cookie from a Cookie header so it never reaches the (untrusted) dev server. */
export function stripPreviewCookie(header: string | undefined): string | undefined {
  if (!header) return header;
  const kept = header
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith(`${PREVIEW_COOKIE}=`));
  return kept.length ? kept.join('; ') : undefined;
}

/** The cookie payload if it grants access to this host. Dev hosts are team-only, so share-link cookies never count there. */
export function cookieGrantsAccess(
  token: string | undefined,
  target: { kind: 'dev' | 'preview'; slug: string },
  secret: string,
  nowSec?: number,
): PreviewTokenPayload | null {
  if (!token) return null;
  const p = verifyPreviewToken(token, secret, nowSec);
  if (!p || p.slug !== target.slug) return null;
  return target.kind === 'preview' || !p.sub.startsWith(SHARE_SUB_PREFIX) ? p : null;
}

export function issueCookie(
  slug: string,
  sub: string,
  secret: string,
  maxAgeSec: number,
  nowSec: number,
): string {
  const token = signPreviewToken({ slug, sub, exp: nowSec + maxAgeSec }, secret);
  // Host-only (no Domain) and SameSite=None so it works inside the builder's cross-site iframe.
  return `${PREVIEW_COOKIE}=${token}; Max-Age=${maxAgeSec}; Path=/; Secure; HttpOnly; SameSite=None`;
}

export function shareSub(linkId: string): string {
  return `${SHARE_SUB_PREFIX}${linkId}`;
}

/** path + query with our access params removed. */
export function stripAccessParams(url: URL): string {
  const params = new URLSearchParams(url.search);
  params.delete(PREVIEW_TOKEN_PARAM);
  params.delete(SHARE_TOKEN_PARAM);
  const q = params.toString();
  // A leading '//' would make the redirect Location another host (P10.7 F7).
  return url.pathname.replace(/^\/{2,}/, '/') + (q ? `?${q}` : '');
}

export function authRedirectUrl(appUrl: string, host: string, pathAndQuery: string): string {
  const u = new URL('/api/preview-auth', appUrl);
  u.searchParams.set('host', host);
  u.searchParams.set('path', pathAndQuery);
  return u.toString();
}

export type Target =
  { kind: 'dev'; slug: string } | { kind: 'preview'; slug: string; version: number | null };
export type AccessDeps = {
  secret: string;
  appUrl: string;
  findProject(slug: string): Promise<{ id: string; previewPublic: boolean } | null>;
  findShareLink(slug: string, token: string): Promise<{ id: string; expiresAt: Date } | null>;
  /** Lets a revoked link stop working before its cookie expires. */
  shareLinkActive(linkId: string): Promise<boolean>;
  nowSec?: number;
};
export type AccessResult =
  { action: 'allow' } | { action: 'redirect'; location: string; setCookie?: string };

/** The preview access flow from docs/contracts.md. `host` is the request Host header, `url` the request URL. */
export async function checkAccess(
  target: Target,
  host: string,
  url: URL,
  cookieHeader: string | undefined,
  deps: AccessDeps,
): Promise<AccessResult> {
  const now = deps.nowSec ?? Math.floor(Date.now() / 1000);
  const cleanPath = stripAccessParams(url);

  const teamToken = url.searchParams.get(PREVIEW_TOKEN_PARAM);
  if (teamToken) {
    const p = verifyPreviewToken(teamToken, deps.secret, now);
    if (p && p.slug === target.slug && !p.sub.startsWith(SHARE_SUB_PREFIX)) {
      return {
        action: 'redirect',
        location: cleanPath,
        setCookie: issueCookie(target.slug, p.sub, deps.secret, COOKIE_MAX_AGE_SEC, now),
      };
    }
  }

  const shareToken = url.searchParams.get(SHARE_TOKEN_PARAM);
  if (shareToken && target.kind === 'preview') {
    const link = await deps.findShareLink(target.slug, shareToken);
    const maxAge = link
      ? Math.min(Math.floor(link.expiresAt.getTime() / 1000) - now, COOKIE_MAX_AGE_SEC)
      : 0;
    if (link && maxAge > 0) {
      return {
        action: 'redirect',
        location: cleanPath,
        setCookie: issueCookie(target.slug, shareSub(link.id), deps.secret, maxAge, now),
      };
    }
  }

  const cookie = cookieGrantsAccess(
    parseCookies(cookieHeader)[PREVIEW_COOKIE],
    target,
    deps.secret,
    now,
  );
  const cookieOk =
    cookie !== null &&
    (!cookie.sub.startsWith(SHARE_SUB_PREFIX) ||
      (await deps.shareLinkActive(cookie.sub.slice(SHARE_SUB_PREFIX.length))));
  const allowed =
    cookieOk ||
    (target.kind === 'preview' && (await deps.findProject(target.slug))?.previewPublic === true);
  if (!allowed)
    return { action: 'redirect', location: authRedirectUrl(deps.appUrl, host, cleanPath) };
  const hadAccessParams = teamToken !== null || shareToken !== null;
  return hadAccessParams ? { action: 'redirect', location: cleanPath } : { action: 'allow' };
}

import { createSign } from 'node:crypto';

const API = 'https://api.github.com';

/** A GitHub API failure. The message holds the method, path, status and GitHub's own message, never a token or key. */
export class GithubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GithubError';
  }
}

/** One GitHub App installation on `org`. `request` authenticates with an installation token. */
export interface GithubClient {
  readonly org: string;
  request<T>(method: string, path: string, body?: unknown): Promise<T>;
}

export type GithubAppConfig = {
  appId: string;
  privateKey: string;
  org: string;
  fetch?: typeof fetch;
  now?: () => number;
};

const b64url = (s: string | Buffer) => Buffer.from(s).toString('base64url');

/** App JWT (RS256), valid 9 minutes from 60 s ago to absorb clock drift (GitHub caps it at 10). */
export function appJwt(appId: string, privateKey: string, nowMs = Date.now()): string {
  const iat = Math.floor(nowMs / 1000) - 60;
  const head = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(
    JSON.stringify({ iat, exp: iat + 600, iss: appId }),
  )}`;
  // .env files often carry the PEM on one line with literal \n.
  const key = privateKey.replaceAll('\\n', '\n');
  return `${head}.${createSign('RSA-SHA256').update(head).sign(key, 'base64url')}`;
}

export function createGithubClient(cfg: GithubAppConfig): GithubClient {
  const doFetch = cfg.fetch ?? fetch;
  const now = cfg.now ?? Date.now;
  let token: { value: string; expiresAt: number } | undefined;

  async function call<T>(auth: string, method: string, path: string, body?: unknown): Promise<T> {
    const res = await doFetch(`${API}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${auth}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = '';
      try {
        const b = JSON.parse(text) as { message?: unknown; errors?: { message?: unknown }[] };
        // A 422's reason (e.g. "name already exists on this account") is in errors[].message.
        const details = (Array.isArray(b.errors) ? b.errors : [])
          .map((e) => e?.message)
          .filter((m) => typeof m === 'string');
        msg = [String(b.message ?? ''), ...details].join(' ');
      } catch {
        // non-JSON error body: keep the status only
      }
      throw new GithubError(res.status, `GitHub ${method} ${path} -> ${res.status} ${msg}`.trim());
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async function installationToken(): Promise<string> {
    if (token && token.expiresAt - 60_000 > now()) return token.value;
    const jwt = appJwt(cfg.appId, cfg.privateKey, now());
    const inst = await call<{ id: number }>(jwt, 'GET', `/orgs/${cfg.org}/installation`);
    const t = await call<{ token: string; expires_at: string }>(
      jwt,
      'POST',
      `/app/installations/${inst.id}/access_tokens`,
    );
    token = { value: t.token, expiresAt: Date.parse(t.expires_at) };
    return t.token;
  }

  return {
    org: cfg.org,
    request: async (method, path, body) => call(await installationToken(), method, path, body),
  };
}

let shared: GithubClient | undefined;

/** The worker's App client, or undefined while the App env is incomplete. */
export function githubFromEnv(e: {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_ORG?: string;
}): GithubClient | undefined {
  if (!e.GITHUB_APP_ID || !e.GITHUB_APP_PRIVATE_KEY || !e.GITHUB_ORG) return undefined;
  shared ??= createGithubClient({
    appId: e.GITHUB_APP_ID,
    privateKey: e.GITHUB_APP_PRIVATE_KEY,
    org: e.GITHUB_ORG,
  });
  return shared;
}

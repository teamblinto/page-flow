import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { appJwt, createGithubClient, GithubError } from './client.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('GitHub App client', () => {
  it('signs an RS256 app JWT, also from a one-line PEM with literal \\n', () => {
    const jwt = appJwt('123', privateKey.replaceAll('\n', '\\n'), 1_000_000_000_000);
    const [h, p, s] = jwt.split('.');
    expect(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, s!, 'base64url')).toBe(
      true,
    );
    const claims = JSON.parse(Buffer.from(p!, 'base64url').toString()) as Record<string, unknown>;
    expect(claims).toEqual({ iss: '123', iat: 999_999_940, exp: 1_000_000_540 });
  });

  it('gets an installation token once, reuses it, and keeps secrets out of errors', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      const u = String(url);
      if (u.endsWith('/orgs/acme/installation')) return json(200, { id: 7 });
      if (u.endsWith('/app/installations/7/access_tokens'))
        return json(201, { token: 'ghs_secret', expires_at: '2100-01-01T00:00:00Z' });
      if (u.endsWith('/repos/acme/missing')) return json(404, { message: 'Not Found' });
      if (u.endsWith('/orgs/acme/repos'))
        return json(422, {
          message: 'Repository creation failed.',
          errors: [{ field: 'name', message: 'name already exists on this account' }],
        });
      return json(200, { ok: true });
    });
    const gh = createGithubClient({ appId: '1', privateKey, org: 'acme', fetch });

    expect(await gh.request('GET', '/repos/acme/a')).toEqual({ ok: true });
    await gh.request('GET', '/repos/acme/b');
    expect(fetch).toHaveBeenCalledTimes(4);
    const auth = (i: number) =>
      (fetch.mock.calls[i]![1]!.headers as Record<string, string>).Authorization;
    expect(auth(2)).toBe('Bearer ghs_secret');
    expect(auth(0)).not.toBe('Bearer ghs_secret');

    const err = await gh.request('GET', '/repos/acme/missing').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubError);
    expect((err as GithubError).status).toBe(404);
    expect((err as GithubError).message).toBe('GitHub GET /repos/acme/missing -> 404 Not Found');
    expect((err as GithubError).message).not.toContain('ghs_secret');

    const exists = await gh.request('POST', '/orgs/acme/repos', {}).catch((e: unknown) => e);
    expect((exists as GithubError).message).toBe(
      'GitHub POST /orgs/acme/repos -> 422 Repository creation failed. name already exists on this account',
    );
  });
});

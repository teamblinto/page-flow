import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { eq } from 'drizzle-orm';
import { account, audit, session, user, verification } from '@page-flow/db';
import { getDb } from './db';
import { env } from './env';

// A full address (you@gmail.com) allows exactly that account; otherwise any address in the domain.
/** Comma-separated rules; each is a domain (`example.com`) or one exact account (`me@gmail.com`). */
export function emailAllowed(rule: string, email: string): boolean {
  const e = email.toLowerCase();
  return rules(rule).some((r) => (r.includes('@') ? e === r : e.endsWith(`@${r}`)));
}

/**
 * The Google sign-in check: an address admitted by a domain rule also needs the id token's `hd`
 * (Workspace hosted domain) to be that domain, so a personal Google account on a workspace address
 * is refused. Exact-account rules need no `hd`.
 */
export function googleProfileAllowed(rule: string, email: string, hd: unknown): boolean {
  const e = email.toLowerCase();
  return rules(rule).some((r) =>
    r.includes('@')
      ? e === r
      : e.endsWith(`@${r}`) && typeof hd === 'string' && hd.toLowerCase() === r,
  );
}

const rules = (rule: string) =>
  rule
    .toLowerCase()
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean);

/** Records a sign-in refused by GOOGLE_WORKSPACE_DOMAIN. The address is never stored or logged. */
async function refused(userId: string | null): Promise<false> {
  console.warn('sign-in refused: account outside GOOGLE_WORKSPACE_DOMAIN');
  await audit(getDb(), {
    actorId: userId,
    action: 'auth.sign_in_refused',
    data: { reason: 'domain' },
  });
  return false;
}

function createAuth() {
  const e = env();
  const secure = e.APP_URL.startsWith('https://');
  const allowedEmail = (email: string) => emailAllowed(e.GOOGLE_WORKSPACE_DOMAIN, email);
  // Personal Google accounts carry no `hd` claim, so it is only sent for a single domain rule.
  const only = rules(e.GOOGLE_WORKSPACE_DOMAIN);
  const hd = only.length === 1 && !only[0]!.includes('@') ? only[0] : undefined;

  return betterAuth({
    baseURL: e.APP_URL,
    secret: e.BETTER_AUTH_SECRET,
    trustedOrigins: [e.APP_URL],
    database: drizzleAdapter(getDb(), {
      provider: 'pg',
      schema: { user, session, account, verification },
    }),
    socialProviders: {
      // `hd` is sent as a hint; mapProfileToUser enforces it per rule on the verified id token.
      google: {
        clientId: e.GOOGLE_CLIENT_ID,
        clientSecret: e.GOOGLE_CLIENT_SECRET,
        hd,
        // An empty email makes Better Auth refuse the sign-in (email_not_found) before any user or session exists.
        mapProfileToUser: async (p) => {
          if (googleProfileAllowed(e.GOOGLE_WORKSPACE_DOMAIN, p.email ?? '', p.hd)) return {};
          await refused(null);
          return { email: '' };
        },
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (u) => allowedEmail(u.email) || (await refused(null)),
        },
      },
      session: {
        create: {
          before: async (s) => {
            const [row] = await getDb()
              .select({ email: user.email })
              .from(user)
              .where(eq(user.id, s.userId));
            return (!!row && allowedEmail(row.email)) || (await refused(s.userId));
          },
          // Every session starts with a sign-in; Better Auth creates one per successful OAuth callback.
          after: async (s) => {
            await audit(getDb(), { actorId: s.userId, action: 'auth.sign_in' });
          },
        },
      },
    },
    advanced: {
      // Better Auth turns its Origin and CSRF checks off when NODE_ENV is `test`; keep them on everywhere.
      disableOriginCheck: false,
      disableCSRFCheck: false,
      ...(secure
        ? {
            // Better Auth only knows `__Secure-`; we name cookies `__Host-` ourselves and set the attributes it requires.
            useSecureCookies: false,
            cookiePrefix: '__Host-pf',
            defaultCookieAttributes: { secure: true, path: '/', sameSite: 'lax', httpOnly: true },
          }
        : { cookiePrefix: 'pf' }),
    },
  });
}

type Auth = ReturnType<typeof createAuth>;
const g = globalThis as typeof globalThis & { __pfAuth?: Auth };

export function getAuth(): Auth {
  return (g.__pfAuth ??= createAuth());
}

/** The signed-in session, or null; a user since removed from GOOGLE_WORKSPACE_DOMAIN gets null. */
export async function getSession(headers: Headers) {
  const s = await getAuth().api.getSession({ headers });
  return s && emailAllowed(env().GOOGLE_WORKSPACE_DOMAIN, s.user.email) ? s : null;
}

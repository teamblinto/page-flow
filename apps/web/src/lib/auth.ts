import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { eq } from 'drizzle-orm';
import { account, session, user, verification } from '@page-flow/db';
import { getDb } from './db';
import { env } from './env';

// A full address (you@gmail.com) allows exactly that account; otherwise any address in the domain.
export function emailAllowed(rule: string, email: string): boolean {
  const r = rule.toLowerCase();
  const e = email.toLowerCase();
  return r.includes('@') ? e === r : e.endsWith(`@${r}`);
}

function createAuth() {
  const e = env();
  const secure = e.APP_URL.startsWith('https://');
  const allowedEmail = (email: string) => emailAllowed(e.GOOGLE_WORKSPACE_DOMAIN, email);
  // Personal Google accounts carry no `hd` claim, so it is only sent for a domain rule.
  const hd = e.GOOGLE_WORKSPACE_DOMAIN.includes('@') ? undefined : e.GOOGLE_WORKSPACE_DOMAIN;

  return betterAuth({
    baseURL: e.APP_URL,
    secret: e.BETTER_AUTH_SECRET,
    trustedOrigins: [e.APP_URL],
    database: drizzleAdapter(getDb(), {
      provider: 'pg',
      schema: { user, session, account, verification },
    }),
    socialProviders: {
      // `hd` is sent as a hint and Better Auth also checks the id token's hd claim.
      google: {
        clientId: e.GOOGLE_CLIENT_ID,
        clientSecret: e.GOOGLE_CLIENT_SECRET,
        hd,
      },
    },
    databaseHooks: {
      user: { create: { before: async (u) => allowedEmail(u.email) } },
      session: {
        create: {
          before: async (s) => {
            const [row] = await getDb()
              .select({ email: user.email })
              .from(user)
              .where(eq(user.id, s.userId));
            return !!row && allowedEmail(row.email);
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

export async function getSession(headers: Headers) {
  return getAuth().api.getSession({ headers });
}

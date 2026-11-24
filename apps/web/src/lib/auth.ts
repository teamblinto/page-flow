import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { eq } from 'drizzle-orm';
import { account, session, user, verification } from '@page-flow/db';
import { getDb } from './db';
import { env } from './env';

function createAuth() {
  const e = env();
  const secure = e.APP_URL.startsWith('https://');
  const allowedEmail = (email: string) =>
    email.toLowerCase().endsWith(`@${e.GOOGLE_WORKSPACE_DOMAIN.toLowerCase()}`);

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
        hd: e.GOOGLE_WORKSPACE_DOMAIN,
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
    advanced: secure
      ? {
          // Better Auth only knows `__Secure-`; we name cookies `__Host-` ourselves and set the attributes it requires.
          useSecureCookies: false,
          cookiePrefix: '__Host-pf',
          defaultCookieAttributes: { secure: true, path: '/', sameSite: 'lax', httpOnly: true },
        }
      : { cookiePrefix: 'pf' },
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

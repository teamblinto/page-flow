import { getProjectRole, projects } from '@page-flow/db';
import { parsePreviewHost, PREVIEW_TOKEN_PARAM, signPreviewToken } from '@page-flow/shared';
import { eq } from 'drizzle-orm';
import { HttpError, route } from '@/lib/api';
import { getDb } from '@/lib/db';
import { env } from '@/lib/env';

function toSignIn(req: Request) {
  const url = new URL(req.url);
  const signIn = new URL('/sign-in', env().APP_URL);
  signIn.searchParams.set('next', `${url.pathname}${url.search}`);
  return Response.redirect(signIn, 302);
}

export const GET = route({ onNoSession: toSignIn }, async ({ req, user }) => {
  const url = new URL(req.url);
  const host = url.searchParams.get('host') ?? '';
  const parsed = parsePreviewHost(host, env().ROOT_DOMAIN);
  if (!parsed) throw new HttpError(400, 'bad_host');

  const db = getDb();
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.slug, parsed.slug));
  if (!project || !(await getProjectRole(db, project.id, user.id)))
    throw new HttpError(404, 'not_found');

  // Same scheme as the app: https in production, http for local dev.
  const origin = `${new URL(env().APP_URL).protocol}//${host.toLowerCase()}`;
  const target = new URL(url.searchParams.get('path') ?? '/', origin);
  if (target.origin !== origin) throw new HttpError(400, 'bad_path');
  const exp = Math.floor(Date.now() / 1000) + 5 * 60;
  target.searchParams.set(
    PREVIEW_TOKEN_PARAM,
    signPreviewToken({ slug: parsed.slug, sub: user.id, exp }, env().PREVIEW_TOKEN_SECRET),
  );
  return Response.redirect(target, 302);
});

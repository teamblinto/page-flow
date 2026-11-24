import { projects } from '@page-flow/db';
import { JOBS } from '@page-flow/shared';
import { eq } from 'drizzle-orm';
import { route } from '@/lib/api';
import { getDb } from '@/lib/db';
import { env } from '@/lib/env';
import { enqueue } from '@/lib/queue';

export const POST = route({ minRole: 'viewer' }, async ({ params }) => {
  const projectId = params.id!;
  const [project] = await getDb()
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, projectId));
  await enqueue(JOBS.sandboxStart, { projectId });
  const { APP_URL, ROOT_DOMAIN } = env();
  const host = `${project!.slug}.dev.${ROOT_DOMAIN}`;
  const authUrl = new URL('/api/preview-auth', APP_URL);
  authUrl.search = new URLSearchParams({ host, path: '/' }).toString();
  return Response.json({ iframeUrl: `https://${host}/`, authUrl: authUrl.toString() });
});

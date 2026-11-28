import { projects, readDevSlot, requestDevSlot } from '@page-flow/db';
import { JOBS, type SandboxSessionResponse } from '@page-flow/shared';
import { eq } from 'drizzle-orm';
import { route } from '@/lib/api';
import { getDb } from '@/lib/db';
import { env } from '@/lib/env';
import { enqueue } from '@/lib/queue';

/** How long the route waits for sandbox-start's answer before it falls back to the built preview (D26). */
const DEV_SLOT_WAIT_MS = 10_000;
const POLL_MS = 250;

export const POST = route({ minRole: 'viewer' }, async ({ params }) => {
  const projectId = params.id!;
  const db = getDb();
  const [project] = await db
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, projectId));
  const asked = await requestDevSlot(db, projectId);
  await enqueue(JOBS.sandboxStart, { projectId });

  // D26: the worker answers `dev` (a container runs) or `built` (all slots busy, or it failed to start).
  let mode: SandboxSessionResponse['mode'] = 'built';
  for (const deadline = Date.now() + DEV_SLOT_WAIT_MS; Date.now() < deadline;) {
    const slot = await readDevSlot(db, projectId);
    if (slot.status && slot.status !== 'pending' && slot.at && slot.at >= asked) {
      mode = slot.status;
      break;
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }

  const { APP_URL, ROOT_DOMAIN } = env();
  const host = `${project!.slug}.${mode === 'dev' ? 'dev' : 'preview'}.${ROOT_DOMAIN}`;
  const authUrl = new URL('/api/preview-auth', APP_URL);
  authUrl.search = new URLSearchParams({ host, path: '/' }).toString();
  const body: SandboxSessionResponse = {
    mode,
    iframeUrl: `https://${host}/`,
    authUrl: authUrl.toString(),
  };
  return Response.json(body);
});

import { createHmac, timingSafeEqual } from 'node:crypto';
import { audit, githubRepos } from '@page-flow/db';
import { and, eq } from 'drizzle-orm';
import { getDb } from '@/lib/db';
import { env } from '@/lib/env';

type PushEvent = {
  ref?: string;
  after?: string;
  repository?: { name?: string; owner?: { login?: string; name?: string } };
  pusher?: { name?: string };
  commits?: { message?: string }[];
  forced?: boolean;
  deleted?: boolean;
};

function verify(raw: string, header: string | null, secret: string) {
  if (!header?.startsWith('sha256=')) return false;
  const given = Buffer.from(header.slice(7), 'hex');
  const expected = createHmac('sha256', secret).update(raw).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const isBuilderCommit = (message?: string) => /^Builder-Version:/m.test(message ?? '');

export async function POST(req: Request) {
  const raw = await req.text();
  if (!verify(raw, req.headers.get('x-hub-signature-256'), env().GITHUB_WEBHOOK_SECRET)) {
    return Response.json({ error: 'bad_signature' }, { status: 401 });
  }
  if (req.headers.get('x-github-event') !== 'push') return new Response(null, { status: 204 });

  const event = JSON.parse(raw) as PushEvent;
  const owner = event.repository?.owner?.login ?? event.repository?.owner?.name;
  const name = event.repository?.name;
  if (!owner || !name) return new Response(null, { status: 204 });

  const db = getDb();
  const [repo] = await db
    .select({ projectId: githubRepos.projectId, defaultBranch: githubRepos.defaultBranch })
    .from(githubRepos)
    .where(and(eq(githubRepos.owner, owner), eq(githubRepos.name, name)));
  if (!repo || event.ref !== `refs/heads/${repo.defaultBranch}`)
    return new Response(null, { status: 204 });

  // A force-push or branch delete sends no commits but still rewrites the branch.
  const external =
    !!event.forced ||
    !!event.deleted ||
    (event.commits ?? []).some((c) => !isBuilderCommit(c.message));
  if (external) {
    await db
      .update(githubRepos)
      .set({ outOfSync: true })
      .where(eq(githubRepos.projectId, repo.projectId));
    await audit(db, {
      actorId: 'system',
      action: 'github.external_push',
      projectId: repo.projectId,
      data: { after: event.after, pusher: event.pusher?.name },
    });
  }
  return new Response(null, { status: 204 });
}

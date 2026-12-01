import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { and, asc, count, desc, eq, gt, inArray, isNull, lte } from 'drizzle-orm';
import {
  AccessDeniedError,
  assertProjectAccess,
  githubRepos,
  pageSpecs,
  projects,
  readLatestFigmaImport,
  runEvents,
  runs,
  shareLinks,
  versions,
} from '@page-flow/db';
import { RUN_KINDS, runEventSchema } from '@page-flow/shared';
import { getSession } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { env } from '@/lib/env';
import { figmaImportView } from '@/lib/figma-imports';
import { type ContrastEvent, isContrastEvent } from './plan-review';
import { SyncBadge } from './sync-badge';
import { syncStatus } from './sync-status';
import { Workspace } from './workspace';

export default async function ProjectPage({ params, searchParams }: PageProps<'/projects/[id]'>) {
  const { id } = await params;
  const { tab } = await searchParams;
  const session = await getSession(await headers());
  if (!session) redirect(`/sign-in?next=/projects/${encodeURIComponent(id)}`);
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();

  const db = getDb();
  let role;
  try {
    role = await assertProjectAccess(db, {
      projectId: id,
      userId: session.user.id,
      minRole: 'viewer',
    });
  } catch (err) {
    if (err instanceof AccessDeniedError) notFound();
    throw err;
  }
  const [project] = await db
    .select({
      id: projects.id,
      name: projects.name,
      slug: projects.slug,
      previewPublic: projects.previewPublic,
    })
    .from(projects)
    .where(eq(projects.id, id));
  if (!project) notFound();

  const [spec] = await db
    .select({ id: pageSpecs.id, plan: pageSpecs.plan, createdAt: pageSpecs.createdAt })
    .from(pageSpecs)
    .where(and(eq(pageSpecs.projectId, id), eq(pageSpecs.status, 'proposed')))
    .orderBy(desc(pageSpecs.createdAt))
    .limit(1);
  let contrast: ContrastEvent[] = [];
  if (spec) {
    // A project runs one run at a time, so the spec comes from the last plan (or Figma import, D29)
    // run started before it.
    const [planRun] = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.projectId, id),
          inArray(runs.kind, ['plan', 'figma_import']),
          lte(runs.createdAt, spec.createdAt),
        ),
      )
      .orderBy(desc(runs.createdAt))
      .limit(1);
    if (planRun) {
      const rows = await db
        .select({ payload: runEvents.payload })
        .from(runEvents)
        .where(
          and(
            eq(runEvents.runId, planRun.id),
            inArray(runEvents.type, ['contrast_adjusted', 'contrast_fallback']),
          ),
        )
        .orderBy(asc(runEvents.seq));
      contrast = rows.flatMap((r) => {
        const e = runEventSchema.safeParse(r.payload);
        return e.success && isContrastEvent(e.data) ? [e.data] : [];
      });
    }
  }

  // Shown with the plan only when that import produced it; a later brief plan replaces it.
  const latestImport = spec ? await readLatestFigmaImport(db, id) : null;
  const figmaImport =
    latestImport && latestImport.pageSpecId === spec?.id ? figmaImportView(latestImport) : null;

  const isAdmin = role === 'admin';
  // Only admins may manage links; the token hash never leaves the server.
  const links = isAdmin
    ? await db
        .select({ id: shareLinks.id, label: shareLinks.label, expiresAt: shareLinks.expiresAt })
        .from(shareLinks)
        .where(
          and(
            eq(shareLinks.projectId, id),
            isNull(shareLinks.revokedAt),
            gt(shareLinks.expiresAt, new Date()),
          ),
        )
        .orderBy(desc(shareLinks.createdAt))
    : [];

  const [repo] = await db
    .select({
      owner: githubRepos.owner,
      name: githubRepos.name,
      defaultBranch: githubRepos.defaultBranch,
      outOfSync: githubRepos.outOfSync,
    })
    .from(githubRepos)
    .where(eq(githubRepos.projectId, id));
  const [pending] = repo
    ? await db
        .select({ n: count() })
        .from(versions)
        .where(and(eq(versions.projectId, id), isNull(versions.commitSha)))
    : [];
  const sync = syncStatus(repo, pending?.n ?? 0);

  return (
    <Workspace
      projectId={project.id}
      projectName={project.name}
      initialTab={typeof tab === 'string' ? tab : undefined}
      // A Figma import needs its URL, so it starts from the Figma tab, not the chat.
      runKinds={RUN_KINDS.filter((k) => k !== 'figma_import')}
      plan={spec ? { id: spec.id, spec: spec.plan, contrast } : null}
      figmaImport={figmaImport}
      sharing={{
        slug: project.slug,
        rootDomain: env().ROOT_DOMAIN,
        role,
        previewPublic: project.previewPublic,
        links: links.map((l) => ({ ...l, expiresAt: l.expiresAt.toISOString() })),
      }}
      syncBadge={
        // `repo &&` only narrows the type: sync is non-null exactly when repo exists.
        sync &&
        repo && (
          <SyncBadge
            status={sync}
            owner={repo.owner}
            name={repo.name}
            branch={repo.defaultBranch}
          />
        )
      }
    />
  );
}

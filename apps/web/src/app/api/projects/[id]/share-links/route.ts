import { audit, projects, shareLinks, versions } from '@page-flow/db';
import { hashToken, newOpaqueToken, SHARE_TOKEN_PARAM } from '@page-flow/shared';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { HttpError, route } from '@/lib/api';
import { getDb } from '@/lib/db';
import { env } from '@/lib/env';

const createBody = z.object({
  label: z.string().trim().max(100).optional(),
  expiresInDays: z.number().int().min(1).max(30).default(7),
});

export const POST = route(
  { minRole: 'admin', body: createBody },
  async ({ params, user, body }) => {
    const db = getDb();
    const projectId = params.id!;
    const [project] = await db
      .select({ slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, projectId));
    // D12: the link keeps the build of the version that is current when it is created.
    const [latest] = await db
      .select({ id: versions.id })
      .from(versions)
      .where(eq(versions.projectId, projectId))
      .orderBy(desc(versions.number))
      .limit(1);
    const token = newOpaqueToken();
    const [link] = await db
      .insert(shareLinks)
      .values({
        projectId,
        tokenHash: hashToken(token),
        versionId: latest?.id ?? null,
        label: body.label,
        expiresAt: new Date(Date.now() + body.expiresInDays * 86_400_000),
        createdBy: user.id,
      })
      .returning({ id: shareLinks.id, expiresAt: shareLinks.expiresAt });
    await audit(db, {
      actorId: user.id,
      action: 'share_link.create',
      projectId,
      data: { linkId: link!.id },
    });
    const url = `https://${project!.slug}.preview.${env().ROOT_DOMAIN}/?${SHARE_TOKEN_PARAM}=${token}`;
    return Response.json({ id: link!.id, url, expiresAt: link!.expiresAt }, { status: 201 });
  },
);

export const DELETE = route(
  { minRole: 'admin', body: z.object({ id: z.uuid() }) },
  async ({ params, user, body }) => {
    const db = getDb();
    const projectId = params.id!;
    const revoked = await db
      .update(shareLinks)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(shareLinks.id, body.id),
          eq(shareLinks.projectId, projectId),
          isNull(shareLinks.revokedAt),
        ),
      )
      .returning({ id: shareLinks.id });
    if (revoked.length === 0) throw new HttpError(404, 'not_found');
    await audit(db, {
      actorId: user.id,
      action: 'share_link.revoke',
      projectId,
      data: { linkId: body.id },
    });
    return new Response(null, { status: 204 });
  },
);

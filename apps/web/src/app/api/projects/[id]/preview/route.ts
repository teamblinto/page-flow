import { audit, projects } from '@page-flow/db';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { route } from '@/lib/api';
import { getDb } from '@/lib/db';

export const PATCH = route(
  { minRole: 'admin', body: z.object({ public: z.boolean() }) },
  async ({ params, user, body }) => {
    const db = getDb();
    await db
      .update(projects)
      .set({ previewPublic: body.public })
      .where(eq(projects.id, params.id!));
    await audit(db, {
      actorId: user.id,
      action: 'preview.visibility',
      projectId: params.id!,
      data: { public: body.public },
    });
    return Response.json({ previewPublic: body.public });
  },
);

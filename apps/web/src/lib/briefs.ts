import { briefs, type Db } from '@page-flow/db';
import { pageBriefSchema, type PageBrief } from '@page-flow/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { route } from './api';
import { getDb } from './db';

export const putBriefBody = z.object({ content: pageBriefSchema });

/** Appends the next brief revision for the project. */
export async function writeBrief(
  db: Db,
  input: { projectId: string; userId: string; content: PageBrief },
) {
  const [brief] = await db
    .insert(briefs)
    .values({
      projectId: input.projectId,
      content: input.content,
      createdBy: input.userId,
      revision: sql`(select coalesce(max(${briefs.revision}), 0) + 1 from ${briefs} where ${briefs.projectId} = ${input.projectId})`,
    })
    .returning({ id: briefs.id, revision: briefs.revision });
  return brief!;
}

// Lives here, not in route.ts, so tests can import it without the `@/` alias.
export const putBrief = route(
  { minRole: 'member', body: putBriefBody },
  async ({ params, user, body }) =>
    Response.json({
      brief: await writeBrief(getDb(), {
        projectId: params.id!,
        userId: user.id,
        content: body.content,
      }),
    }),
);

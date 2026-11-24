import { createHash } from 'node:crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { VersionSource } from '@page-flow/shared';
import type { Db } from './client.js';
import { fileContents, projectState, projects, versions } from './schema.js';

const ASSETS_PREFIX = 'public/assets/';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export async function createVersion(
  db: Db,
  opts: {
    projectId: string;
    files: Map<string, string>;
    removed?: string[];
    source: VersionSource;
    summary: string;
    authorId: string | null;
  },
): Promise<{ id: string; number: number }> {
  // Asset contents live in ASSETS_DIR, so text stored here would be dropped by readVersionFiles.
  for (const p of opts.files.keys()) {
    if (p.startsWith(ASSETS_PREFIX)) {
      throw new Error(
        `createVersion: ${p} is under ${ASSETS_PREFIX}; assets cannot be stored as text files`,
      );
    }
  }
  return db.transaction(async (tx) => {
    // The row lock serialises writers, so the latest version is a safe parent.
    const [project] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, opts.projectId))
      .for('update');
    if (!project) throw new Error(`project ${opts.projectId} not found`);

    const rows = [...opts.files].map(([path, content]) => ({
      path,
      hash: sha256(content),
      content,
    }));
    if (rows.length) {
      await tx
        .insert(fileContents)
        .values(rows.map(({ hash, content }) => ({ projectId: opts.projectId, hash, content })))
        .onConflictDoNothing();
    }
    const [parent] = await tx
      .select({ id: versions.id, number: versions.number, manifest: versions.manifest })
      .from(versions)
      .where(eq(versions.projectId, opts.projectId))
      .orderBy(desc(versions.number))
      .limit(1);
    const manifest: Record<string, string> = {
      ...parent?.manifest,
      ...Object.fromEntries(rows.map((r) => [r.path, r.hash])),
    };
    for (const p of opts.removed ?? []) delete manifest[p];

    const [version] = await tx
      .insert(versions)
      .values({
        projectId: opts.projectId,
        parentId: parent?.id ?? null,
        number: (parent?.number ?? 0) + 1,
        source: opts.source,
        manifest,
        summary: opts.summary,
        authorId: opts.authorId,
      })
      .returning({ id: versions.id, number: versions.number });
    await tx
      .update(projectState)
      .set({ baseVersionId: version!.id, dirty: false })
      .where(eq(projectState.projectId, opts.projectId));
    return version!;
  });
}

export async function readVersionFiles(
  db: Db,
  opts: { projectId: string; versionId: string },
): Promise<{ number: number; files: Map<string, string>; assets: string[] }> {
  const [version] = await db
    .select({ number: versions.number, manifest: versions.manifest })
    .from(versions)
    .where(and(eq(versions.id, opts.versionId), eq(versions.projectId, opts.projectId)));
  if (!version) throw new Error(`version ${opts.versionId} not found in project ${opts.projectId}`);

  const entries = Object.entries(version.manifest);
  const assets = entries.map(([p]) => p).filter((p) => p.startsWith(ASSETS_PREFIX));
  const sources = entries.filter(([p]) => !p.startsWith(ASSETS_PREFIX));
  const blobs = sources.length
    ? await db
        .select({ hash: fileContents.hash, content: fileContents.content })
        .from(fileContents)
        .where(
          and(
            eq(fileContents.projectId, opts.projectId),
            inArray(fileContents.hash, [...new Set(sources.map(([, h]) => h))]),
          ),
        )
    : [];
  const byHash = new Map(blobs.map((b) => [b.hash, b.content]));
  const files = new Map<string, string>();
  for (const [p, h] of sources) {
    const content = byHash.get(h);
    if (content === undefined)
      throw new Error(`missing content for ${p} in version ${opts.versionId}`);
    files.set(p, content);
  }
  return { number: version.number, files, assets };
}

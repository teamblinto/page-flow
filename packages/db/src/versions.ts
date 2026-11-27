import { createHash } from 'node:crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  ASSETS_MANIFEST_PREFIX as ASSETS_PREFIX,
  assetRefs,
  PROCESSED_IMAGE_EXT,
  SHA256_HEX_RE,
  type VersionSource,
} from '@page-flow/shared';
import type { Db } from './client.js';
import { assets, fileContents, projectState, projects, versions } from './schema.js';

/** An `assets` entry of createVersion is not a `ready` image asset of the project. Fixed message, no hash. */
export class VersionAssetError extends Error {
  constructor() {
    super('createVersion: an asset is not a ready image asset of this project');
    this.name = 'VersionAssetError';
  }
}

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
    /** `processed_hash` of `ready` image assets of this project, added as `public/assets/<hash>.<ext>` (D20). */
    assets?: string[];
    /**
     * D24: the version's `public/assets/` entries become exactly the images its source files reference
     * (`assetRefs` over the new manifest's sources). Each must be a `ready` image of this project with that
     * extension, else VersionAssetError. Not combined with `assets`.
     */
    assetsFromSources?: boolean;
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

    const [parent] = await tx
      .select({ id: versions.id, number: versions.number, manifest: versions.manifest })
      .from(versions)
      .where(eq(versions.projectId, opts.projectId))
      .orderBy(desc(versions.number))
      .limit(1);

    // [hash, ext | null]: ext is checked against the asset's processed_mime when the caller named one.
    let wanted: [string, string | null][];
    if (opts.assetsFromSources) {
      if (opts.assets) throw new Error('createVersion: pass assets or assetsFromSources, not both');
      const sources = await newManifestSources(tx, opts.projectId, parent?.manifest ?? {}, opts);
      wanted = sources.flatMap((text) =>
        assetRefs(text).map((r) => [r.hash, r.ext] as [string, string]),
      );
    } else {
      wanted = [...new Set(opts.assets ?? [])].map((h) => [h, null]);
    }
    const valid = [...new Set(wanted.map(([h]) => h).filter((h) => SHA256_HEX_RE.test(h)))];
    const found = valid.length
      ? await tx
          .select({ hash: assets.processedHash, mime: assets.processedMime })
          .from(assets)
          .where(
            and(
              eq(assets.projectId, opts.projectId),
              eq(assets.status, 'ready'),
              inArray(assets.processedHash, valid),
            ),
          )
      : [];
    const extByHash = new Map<string, string>();
    for (const a of found) {
      const ext = PROCESSED_IMAGE_EXT[a.mime as keyof typeof PROCESSED_IMAGE_EXT];
      if (a.hash && ext) extByHash.set(a.hash, ext);
    }
    const assetEntries: Record<string, string> = {};
    for (const [h, refExt] of wanted) {
      const ext = extByHash.get(h);
      if (!ext || (refExt !== null && refExt !== ext)) throw new VersionAssetError();
      assetEntries[`${ASSETS_PREFIX}${h}.${ext}`] = h;
    }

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
    const inherited = Object.entries(parent?.manifest ?? {}).filter(
      // D24: the asset set is recomputed, so stale entries are not carried forward.
      ([p]) => !(opts.assetsFromSources && p.startsWith(ASSETS_PREFIX)),
    );
    const manifest: Record<string, string> = {
      ...Object.fromEntries(inherited),
      ...Object.fromEntries(rows.map((r) => [r.path, r.hash])),
      ...assetEntries,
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

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Text of every source file the new manifest will hold: the parent's, minus `removed`, with `files` on top. */
async function newManifestSources(
  tx: Tx,
  projectId: string,
  parentManifest: Record<string, string>,
  opts: { files: Map<string, string>; removed?: string[] },
): Promise<string[]> {
  const removed = new Set(opts.removed ?? []);
  const kept = Object.entries(parentManifest).filter(
    ([p]) => !p.startsWith(ASSETS_PREFIX) && !removed.has(p) && !opts.files.has(p),
  );
  const hashes = [...new Set(kept.map(([, h]) => h))];
  const rows = hashes.length
    ? await tx
        .select({ hash: fileContents.hash, content: fileContents.content })
        .from(fileContents)
        .where(and(eq(fileContents.projectId, projectId), inArray(fileContents.hash, hashes)))
    : [];
  if (rows.length !== hashes.length)
    throw new Error('createVersion: parent version has missing file contents');
  return [
    ...rows.map((r) => r.content),
    ...[...opts.files].filter(([p]) => !removed.has(p)).map(([, c]) => c),
  ];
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

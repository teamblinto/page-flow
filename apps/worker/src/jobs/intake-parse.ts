import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { assets } from '@page-flow/db';
import { parsedDocSchema, type ParsedDoc } from '@page-flow/shared';
import { env } from '../env.js';
import { runOneShot } from '../sandbox/docker.js';
import type { Ctx } from './run.js';

const PARSE_MEMORY = 512 * 1024 ** 2;
const PARSE_TIMEOUT_MS = 2 * 60_000;
const MAX_STDOUT = 1024 ** 2;

const KIND_BY_MIME: Record<string, ParsedDoc['kind']> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/webp': 'image',
  'image/gif': 'image',
  'image/svg+xml': 'image',
};

const inputSchema = z.object({
  projectId: z.uuid(),
  assetIds: z.array(z.uuid()).min(1).max(20),
});

// D20 raw upload path; checked so a bad row can never bind another project's file or a path outside raw/.
const RAW_PATH = /^raw\/([0-9a-f-]{36})\/[0-9a-f]{64}\.[a-z0-9]{1,10}$/;

/**
 * Host path of a raw upload, after checking through the read-only ASSETS_DIR view that it is a file of this project.
 * A `figma` asset keeps no raw file (D29e; its path is a `figma:` marker), so it is refused before the path is read.
 */
export async function rawHostPath(
  projectId: string,
  asset: { id: string; path: string; source: 'upload' | 'figma' },
) {
  if (asset.source !== 'upload')
    throw new Error(`Upload ${asset.id} is a Figma image and has no raw file.`);
  if (RAW_PATH.exec(asset.path)?.[1] !== projectId)
    throw new Error(`Upload ${asset.id} has an invalid path.`);
  const stat = await lstat(path.join(env.ASSETS_DIR, asset.path)).catch(() => null);
  if (!stat?.isFile()) throw new Error(`Upload ${asset.id} has no stored file.`);
  return path.posix.join(env.ASSETS_HOST_DIR, asset.path);
}

/**
 * Extracts text from a project's ready uploads in the intake image (D15).
 * Errors carry a message fit for the run stream; no document text is logged.
 */
export async function parseUploads(
  ctx: Ctx,
  input: { projectId: string; assetIds: string[] },
): Promise<ParsedDoc[]> {
  const { projectId, assetIds } = inputSchema.parse(input);
  const ids = [...new Set(assetIds)];
  const rows = await ctx.db
    .select({
      id: assets.id,
      mime: assets.mime,
      path: assets.path,
      status: assets.status,
      source: assets.source,
    })
    .from(assets)
    .where(and(eq(assets.projectId, projectId), inArray(assets.id, ids)));
  const byId = new Map(rows.map((r) => [r.id, r]));

  const cmd = ['parse'];
  const readOnlyBinds: [string, string][] = [];
  for (const id of ids) {
    const a = byId.get(id);
    if (!a) throw new Error(`Upload ${id} was not found in this project.`);
    // Checked before status and type: a figma row is `ready` and an image, but has nothing under raw/ to parse.
    if (a.source === 'figma')
      throw new Error(`Upload ${id} is a Figma image and cannot be parsed.`);
    if (a.status !== 'ready') throw new Error(`Upload ${id} is not ready (${a.status}).`);
    const kind = KIND_BY_MIME[a.mime];
    if (!kind) throw new Error(`Upload ${id} (${a.mime}) cannot be parsed.`);
    cmd.push(`${id}:${kind}`);
    readOnlyBinds.push([await rawHostPath(projectId, a), `/in/${id}`]);
  }

  const { exitCode, stdout } = await runOneShot({
    projectId,
    image: env.INTAKE_IMAGE,
    cmd,
    readOnlyBinds,
    memoryBytes: PARSE_MEMORY,
    timeoutMs: PARSE_TIMEOUT_MS,
    maxStdoutBytes: MAX_STDOUT,
  });
  // Parser stderr/stdout can quote document content, so errors carry fixed text and only codes are logged.
  const fail = (reason: string, message: string) => {
    ctx.log.warn({ projectId, exitCode, reason }, 'upload parse failed');
    return new Error(message);
  };
  if (exitCode === 124)
    throw fail('timeout', `Reading the uploads timed out after ${PARSE_TIMEOUT_MS / 1000} s.`);
  if (stdout === null)
    throw fail('too_large', 'Text extracted from the uploads is larger than 1 MB.');
  if (exitCode !== 0) throw fail('exit', `Reading the uploads failed (exit ${exitCode}).`);

  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    json = undefined;
  }
  const docs = z.array(parsedDocSchema).safeParse(json);
  if (
    !docs.success ||
    docs.data.length !== ids.length ||
    docs.data.some((d, i) => d.assetId !== ids[i])
  ) {
    throw fail('invalid_output', 'Reading the uploads failed: invalid parse output.');
  }
  ctx.log.info({ projectId, count: docs.data.length }, 'uploads parsed');
  return docs.data;
}

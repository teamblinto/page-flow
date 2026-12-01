import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { assets } from '@page-flow/db';
import {
  assetProcessPayloadSchema,
  PROCESSED_IMAGE_EXT,
  type JobPayloads,
} from '@page-flow/shared';
import { env } from '../env.js';
import { runOneShot } from '../sandbox/docker.js';
import { rawHostPath } from './intake-parse.js';
import { loadProject } from './project.js';
import type { Ctx } from './run.js';

const PROCESS_MEMORY = 512 * 1024 ** 2;
const PROCESS_TIMEOUT_MS = 2 * 60_000;
const MAX_STDOUT = 4096;

// Shared with createVersion, so a `ready` image always has a manifest extension.
const IMAGE_EXT: Record<string, string> = PROCESSED_IMAGE_EXT;
const DOC_MIMES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

const outputSchema = z.object({
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  mime: z.enum(Object.keys(IMAGE_EXT) as [string, ...string[]]),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

const has = (b: Buffer, sig: number[] | string, offset = 0) => {
  const s = typeof sig === 'string' ? Buffer.from(sig, 'latin1') : Buffer.from(sig);
  return b.subarray(offset, offset + s.length).equals(s);
};

/** Type from magic bytes, for the types this job may mark `ready`; same signatures as web's sniff. */
export function sniffMime(b: Buffer): string | null {
  if (has(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (has(b, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (has(b, 'RIFF') && has(b, 'WEBP', 8)) return 'image/webp';
  if (has(b, 'GIF87a') || has(b, 'GIF89a')) return 'image/gif';
  if (has(b, '%PDF-')) return 'application/pdf';
  if (has(b, [0x50, 0x4b, 0x03, 0x04]) && b.includes('word/document.xml'))
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  return null;
}

/**
 * Re-encodes an uploaded image in the intake image (D15/D20), or checks a PDF/DOCX in place.
 * A retry of a settled asset is a no-op. No file content is logged.
 */
export async function handleAssetProcess(
  ctx: Ctx,
  data: JobPayloads['asset-process'],
): Promise<void> {
  const { projectId, assetId } = assetProcessPayloadSchema.parse(data);
  if (!(await loadProject(ctx, 'asset-process', projectId))) return;
  const [a] = await ctx.db
    .select({
      id: assets.id,
      mime: assets.mime,
      path: assets.path,
      status: assets.status,
      source: assets.source,
    })
    .from(assets)
    .where(and(eq(assets.id, assetId), eq(assets.projectId, projectId)));
  if (!a) {
    ctx.log.warn({ projectId, assetId }, 'asset-process: asset not found');
    return;
  }
  if (a.status !== 'pending') return;

  const settle = async (
    status: 'ready' | 'failed',
    reason: string,
    processed: { processedHash: string; processedMime: string } | null = null,
  ) => {
    await ctx.db
      .update(assets)
      .set({
        status,
        processedHash: processed?.processedHash ?? null,
        processedMime: processed?.processedMime ?? null,
      })
      .where(
        and(eq(assets.id, assetId), eq(assets.projectId, projectId), eq(assets.status, 'pending')),
      );
    ctx.log[status === 'ready' ? 'info' : 'warn'](
      { projectId, assetId, status, reason },
      'asset processed',
    );
  };

  let hostRaw: string;
  try {
    hostRaw = await rawHostPath(projectId, a);
  } catch {
    return settle('failed', 'raw file missing or invalid path');
  }

  if (DOC_MIMES.has(a.mime)) {
    const raw = await readFile(path.join(env.ASSETS_DIR, a.path));
    return sniffMime(raw) === a.mime
      ? settle('ready', 'document')
      : settle('failed', 'type mismatch');
  }

  if (!IMAGE_EXT[a.mime] && a.mime !== 'image/svg+xml') return settle('failed', 'unsupported type');

  // shortcut: a Docker API error throws for a pg-boss retry and leaves the asset `pending` once retries run out; add a sweep if that shows up.
  const out = await processImage(projectId, hostRaw);
  if (!out.ok) return settle('failed', out.reason);
  return settle('ready', 'image', out);
}

export type ProcessImageResult =
  { ok: true; processedHash: string; processedMime: string } | { ok: false; reason: string };

/**
 * Re-encodes one image in the intake `process` container and checks what it wrote (D20): the source is bound
 * read-only, the only writable mount is `${ASSETS_HOST_DIR}/processed/<projectId>/`, and the output is re-read
 * through the worker's read-only ASSETS_DIR, re-hashed and sniffed. Used for uploads and Figma images (D29e).
 * `reason` is fixed text, never file content.
 */
export async function processImage(
  projectId: string,
  hostSource: string,
  /** A Figma import passes the time left before its deadline; never more than the container's own cap. */
  timeoutMs: number = PROCESS_TIMEOUT_MS,
): Promise<ProcessImageResult> {
  const fail = (reason: string): ProcessImageResult => ({ ok: false, reason });
  const outDir = path.posix.join('processed', projectId);
  const outStat = await lstat(path.join(env.ASSETS_DIR, outDir)).catch(() => null);
  if (!outStat?.isDirectory()) return fail('processed folder missing');

  const { exitCode, stdout } = await runOneShot({
    projectId,
    image: env.INTAKE_IMAGE,
    cmd: ['process'],
    readOnlyBinds: [[hostSource, '/in/source']],
    writableBind: [path.posix.join(env.ASSETS_HOST_DIR, outDir), '/out'],
    memoryBytes: PROCESS_MEMORY,
    timeoutMs: Math.min(timeoutMs, PROCESS_TIMEOUT_MS),
    maxStdoutBytes: MAX_STDOUT,
  });
  if (exitCode !== 0 || stdout === null) return fail(`container exit ${exitCode}`);

  let out: z.infer<typeof outputSchema>;
  try {
    out = outputSchema.parse(JSON.parse(stdout));
  } catch {
    return fail('invalid process output');
  }

  // The container is untrusted: re-read what it wrote and check it is what it claims.
  const file = path.join(env.ASSETS_DIR, outDir, `${out.hash}.${IMAGE_EXT[out.mime]}`);
  const stat = await lstat(file).catch(() => null);
  if (!stat?.isFile()) return fail('output file missing');
  const bytes = await readFile(file);
  if (createHash('sha256').update(bytes).digest('hex') !== out.hash) return fail('hash mismatch');
  if (sniffMime(bytes) !== out.mime) return fail('type mismatch');
  return { ok: true, processedHash: out.hash, processedMime: out.mime };
}

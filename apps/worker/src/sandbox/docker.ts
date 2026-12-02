import path from 'node:path';
import { Writable } from 'node:stream';
import Docker from 'dockerode';
import { DEV_CONTAINER_IDLE_MS, SLUG_REGEX } from '@page-flow/shared';
import { env } from '../env.js';
import { runtimeImage } from '../kit/catalog.js';

const DEV_MEMORY = 512 * 1024 ** 2;
const MAX_OUTPUT = 64 * 1024;
const LABEL = {
  project: 'page-flow.project',
  slug: 'page-flow.slug',
  kind: 'page-flow.kind',
} as const;

function dockerOptions(host: string): Docker.DockerOptions {
  const u = new URL(host);
  if (u.protocol === 'unix:') return { socketPath: u.pathname };
  // Docker Desktop on Windows, for local runs of the Docker-gated tests. URL drops the `.` in //./pipe/.
  if (u.protocol === 'npipe:') return { socketPath: `//./pipe/${path.posix.basename(u.pathname)}` };
  return {
    host: u.hostname,
    port: u.port || 2375,
    protocol: u.protocol === 'https:' ? 'https' : 'http',
  };
}

export const docker = new Docker(dockerOptions(env.DOCKER_HOST));

function assertSlug(slug: string) {
  if (!SLUG_REGEX.test(slug)) throw new Error(`invalid slug: ${slug}`);
}

const BUILD_DIR = /^\.builds\/([^/]+)\/\d+-[0-9a-f-]{36}$/;

/** A container may mount only that project's workspace (`<slug>`) or one of its build directories. */
export function assertMountDir(slug: string, dir: string) {
  assertSlug(slug);
  if (dir !== slug && BUILD_DIR.exec(dir)?.[1] !== slug) {
    throw new Error(`invalid mount dir: ${dir}`);
  }
}

// The daemon's default json-file driver has no size cap, and runKitOneShot reads the whole log (P10.7 F3).
// Capped json-file rather than `local`: Podman's Docker API rejects `local`, and both honour max-size.
export const KIT_LOG_CONFIG = {
  Type: 'json-file',
  Config: { 'max-size': '1m', 'max-file': '1' },
};

/**
 * `readOnly` for the live workspace (dev server, checks): code the project runs there (a Vite or
 * Tailwind plugin) must not plant files or symlinks the worker later reads (P10.7 F1). Only a
 * per-job build directory is mounted writable.
 */
function hardenedHostConfig(
  dir: string,
  networkMode: string,
  memoryBytes: number,
  readOnly: boolean,
): Docker.HostConfig {
  return {
    Binds: [
      `${path.posix.join(env.WORKSPACES_HOST_DIR, dir)}:/workspace:${readOnly ? 'ro' : 'rw'}`,
    ],
    ReadonlyRootfs: true,
    Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=256m' },
    CapDrop: ['ALL'],
    SecurityOpt: ['no-new-privileges'],
    NetworkMode: networkMode,
    Memory: memoryBytes,
    MemorySwap: memoryBytes,
    PidsLimit: 256,
    LogConfig: KIT_LOG_CONFIG,
  };
}

const baseContainer = async (
  project: { id: string; slug: string; kitVersion: string },
  kind: 'dev' | 'oneshot',
) => ({
  Image: await runtimeImage(project.kitVersion),
  User: '1000:1000',
  WorkingDir: '/workspace',
  Env: ['HOME=/tmp', 'CI=1'],
  Labels: { [LABEL.project]: project.id, [LABEL.slug]: project.slug, [LABEL.kind]: kind },
});

let buildSlot: Promise<unknown> = Promise.resolve();
function inBuildSlot<T>(fn: () => Promise<T>): Promise<T> {
  const next = buildSlot.then(fn, fn);
  buildSlot = next.catch(() => undefined);
  return next;
}

/** An abort ends the wait like a timeout, so the caller kills the container. */
async function waitOrTimeout<T>(
  p: Promise<T>,
  ms: number,
  signal?: AbortSignal,
): Promise<T | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort = () => undefined as void;
  const timedOut = new Promise<'timeout'>((r) => {
    timer = setTimeout(() => r('timeout'), ms);
    onAbort = () => r('timeout');
    if (signal?.aborted) onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([p, timedOut]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

const timeoutNote = (ms: number) => `\n[timed out after ${ms} ms]`;

type KitOneShot = {
  projectId: string;
  slug: string;
  kitVersion: string;
  /** Mounted at /workspace; relative to WORKSPACES_DIR. */
  dir: string;
  cmd: string[];
  /** Mount /workspace read-only; required for the live workspace (`dir` = slug). */
  readOnly?: boolean;
  memoryBytes: number;
  timeoutMs: number;
  /** Aborting kills the container; a run not yet started in the build slot never starts. */
  signal?: AbortSignal;
};

/** A tool image (e.g. INTAKE_IMAGE) with no workspace: inputs are bound read-only, stdout is kept apart from stderr. */
export type ImageOneShot = {
  projectId: string;
  image: string;
  cmd: string[];
  /** [host path, container path]; always read-only. */
  readOnlyBinds: [string, string][];
  /** [host dir, container path]; the only writable mount besides /tmp. */
  writableBind?: [string, string];
  memoryBytes: number;
  timeoutMs: number;
  maxStdoutBytes: number;
};

/** `stdout` is null when it passed `maxStdoutBytes` (the container is then killed). `output` is stderr. */
export function runOneShot(
  opts: ImageOneShot,
): Promise<{ exitCode: number; output: string; stdout: string | null }>;
export function runOneShot(opts: KitOneShot): Promise<{ exitCode: number; output: string }>;
export function runOneShot(opts: KitOneShot | ImageOneShot) {
  return 'image' in opts ? runImageOneShot(opts) : runKitOneShot(opts);
}

function runImageOneShot(opts: ImageOneShot) {
  return inBuildSlot(async () => {
    const container = await docker.createContainer({
      Image: opts.image,
      User: '1000:1000',
      Env: ['HOME=/tmp'],
      Cmd: opts.cmd,
      Labels: { [LABEL.project]: opts.projectId, [LABEL.kind]: 'oneshot' },
      Tty: false,
      AttachStdout: true,
      AttachStderr: true,
      HostConfig: {
        // Mounts, not Binds: a missing source fails the create instead of Docker making a root-owned directory there.
        Mounts: [
          ...opts.readOnlyBinds.map(([Source, Target]) => ({
            Type: 'bind' as const,
            Source,
            Target,
            ReadOnly: true,
          })),
          ...(opts.writableBind
            ? [
                {
                  Type: 'bind' as const,
                  Source: opts.writableBind[0],
                  Target: opts.writableBind[1],
                  ReadOnly: false,
                },
              ]
            : []),
        ],
        ReadonlyRootfs: true,
        Tmpfs: { '/tmp': 'rw,nosuid,nodev,noexec,size=64m' },
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        NetworkMode: 'none',
        Memory: opts.memoryBytes,
        MemorySwap: opts.memoryBytes,
        PidsLimit: 64,
        // Output is read from the attach stream; nothing lands in Docker's log files.
        LogConfig: { Type: 'none', Config: {} },
      },
    });
    try {
      const stream = await container.attach({ stream: true, stdout: true, stderr: true });
      const chunks: Buffer[] = [];
      let size = 0;
      let overflow = false;
      let stderr = '';
      docker.modem.demuxStream(
        stream,
        new Writable({
          write(chunk: Buffer, _enc, cb) {
            size += chunk.length;
            if (size <= opts.maxStdoutBytes) chunks.push(chunk);
            else if (!overflow) {
              overflow = true;
              chunks.length = 0;
              void container.kill().catch(() => undefined);
            }
            cb();
          },
        }),
        new Writable({
          write(chunk: Buffer, _enc, cb) {
            stderr = (stderr + chunk.toString('utf8')).slice(-MAX_OUTPUT);
            cb();
          },
        }),
      );
      const ended = new Promise<void>((r) =>
        stream.once('end', r).once('close', r).once('error', r),
      );
      await container.start();
      const result = await waitOrTimeout(
        Promise.all([container.wait() as Promise<{ StatusCode: number }>, ended]),
        opts.timeoutMs,
      );
      if (result === 'timeout') {
        await container.kill().catch(() => undefined);
        return { exitCode: 124, output: stderr + timeoutNote(opts.timeoutMs), stdout: '' };
      }
      const stdout = overflow ? null : Buffer.concat(chunks).toString('utf8');
      return { exitCode: result[0].StatusCode, output: stderr, stdout };
    } finally {
      await container.remove({ force: true }).catch(() => undefined);
    }
  });
}

async function runKitOneShot(opts: KitOneShot): Promise<{ exitCode: number; output: string }> {
  assertMountDir(opts.slug, opts.dir);
  if (opts.dir === opts.slug && !opts.readOnly) {
    throw new Error('the live workspace is mounted read-only');
  }
  const base = await baseContainer(
    { id: opts.projectId, slug: opts.slug, kitVersion: opts.kitVersion },
    'oneshot',
  );
  return inBuildSlot(async () => {
    opts.signal?.throwIfAborted();
    const container = await docker.createContainer({
      ...base,
      Cmd: opts.cmd,
      Tty: true, // merges stdout/stderr into one un-multiplexed log
      HostConfig: hardenedHostConfig(opts.dir, 'none', opts.memoryBytes, opts.readOnly ?? false),
    });
    try {
      await container.start();
      const result = await waitOrTimeout(
        container.wait() as Promise<{ StatusCode: number }>,
        opts.timeoutMs,
        opts.signal,
      );
      if (result === 'timeout') await container.kill().catch(() => undefined);
      const logs = (await container.logs({ stdout: true, stderr: true })).toString('utf8');
      const output = logs.length > MAX_OUTPUT ? logs.slice(-MAX_OUTPUT) : logs;
      return result === 'timeout'
        ? { exitCode: 124, output: output + timeoutNote(opts.timeoutMs) }
        : { exitCode: result.StatusCode, output };
    } finally {
      await container.remove({ force: true }).catch(() => undefined);
    }
  });
}

const devLastUsedAt = new Map<string, number>();

const devName = (slug: string) => `pf-dev-${slug}`;

/** Compose labels the preview gateway; it is the only container besides the dev server on a dev network. */
export const GATEWAY_FILTER = [
  'com.docker.compose.project=page-flow',
  'com.docker.compose.service=preview-gateway',
];

const ignoreStatus =
  (...codes: number[]) =>
  (err: { statusCode?: number }) => {
    if (!codes.includes(err.statusCode ?? 0)) throw err;
  };

/**
 * One internal network per dev container (name `pf-dev-<slug>`, like the container), joined only by the preview
 * gateway: code a project runs in its dev server cannot reach another project's dev server (P10.7 F4, R3), the
 * internet or Postgres. Idempotent; also re-joins a gateway that was recreated since.
 */
async function ensureDevNetwork(slug: string): Promise<string> {
  const name = devName(slug);
  const net = docker.getNetwork(name);
  let info = (await net.inspect().catch(ignoreStatus(404))) as
    Docker.NetworkInspectInfo | undefined;
  if (!info) {
    await docker
      .createNetwork({
        Name: name,
        Internal: true,
        CheckDuplicate: true,
        Labels: { [LABEL.slug]: slug, [LABEL.kind]: 'dev' },
      })
      .catch(ignoreStatus(409));
    info = (await net.inspect()) as Docker.NetworkInspectInfo;
  }
  if (info.Internal !== true) throw new Error(`network ${name} exists and is not internal`);
  const joined = new Set(Object.keys(info.Containers ?? {}));
  for (const g of await docker.listContainers({ filters: { label: GATEWAY_FILTER } })) {
    // 403: already connected (a race with another sandbox-start).
    if (!joined.has(g.Id)) await net.connect({ Container: g.Id }).catch(ignoreStatus(403));
  }
  return name;
}

async function removeDevNetwork(slug: string) {
  const net = docker.getNetwork(devName(slug));
  const info = (await net.inspect().catch(ignoreStatus(404))) as
    Docker.NetworkInspectInfo | undefined;
  if (!info) return;
  for (const id of Object.keys(info.Containers ?? {})) {
    await net.disconnect({ Container: id, Force: true }).catch(ignoreStatus(404, 403));
  }
  await net.remove().catch(ignoreStatus(404));
}

export async function syncDevContainers(): Promise<void> {
  const list = await docker.listContainers({ filters: { label: [`${LABEL.kind}=dev`] } });
  const running = new Set<string>();
  devLastUsedAt.clear();
  // shortcut: last use is unknown after a worker restart, so running containers count as just used; fine while restarts are rare.
  for (const c of list) {
    const slug = c.Labels[LABEL.slug];
    // Started before the workspace was mounted read-only (P10.7): never adopt one with a writable workspace.
    if (c.Mounts?.some((m) => m.Destination === '/workspace' && m.RW)) {
      await docker
        .getContainer(c.Id)
        .remove({ force: true })
        .catch(() => undefined);
      continue;
    }
    if (slug && c.State === 'running') {
      devLastUsedAt.set(slug, Date.now());
      running.add(slug);
    }
  }
  // A dev container that exited on its own (AutoRemove) leaves its network behind.
  const nets = await docker.listNetworks({ filters: { label: [`${LABEL.kind}=dev`] } });
  for (const n of nets) {
    const slug = n.Labels?.[LABEL.slug];
    if (slug && SLUG_REGEX.test(slug) && !running.has(slug)) await removeDevNetwork(slug);
  }
}

async function removeDevContainer(slug: string) {
  devLastUsedAt.delete(slug);
  await docker.getContainer(devName(slug)).remove({ force: true }).catch(ignoreStatus(404));
  await removeDevNetwork(slug);
}

export async function startDevContainer(project: {
  id: string;
  slug: string;
  kitVersion: string;
}): Promise<{ name: string; mode: 'dev' | 'built' }> {
  assertSlug(project.slug);
  const base = await baseContainer(project, 'dev');
  const name = devName(project.slug);
  const existing = await docker
    .getContainer(name)
    .inspect()
    .catch(() => null);
  if (existing?.State.Running) {
    await ensureDevNetwork(project.slug);
    devLastUsedAt.set(project.slug, Date.now());
    return { name, mode: 'dev' };
  }
  if (existing) await removeDevContainer(project.slug);

  // D26: at the cap no container is stopped to make room; the session falls back to the built preview and the
  // idle reaper frees slots.
  if ((await runningDevSlots()) >= env.MAX_DEV_CONTAINERS) return { name, mode: 'built' };

  const container = await docker.createContainer({
    ...base,
    name,
    // The default config loader writes into the read-only /node_modules.
    Cmd: [
      'pnpm',
      'exec',
      'vite',
      '--configLoader',
      'runner',
      '--host',
      '0.0.0.0',
      '--port',
      '5173',
      '--strictPort',
    ],
    ExposedPorts: { '5173/tcp': {} },
    HostConfig: {
      ...hardenedHostConfig(project.slug, await ensureDevNetwork(project.slug), DEV_MEMORY, true),
      AutoRemove: true,
    },
  });
  await container.start();
  devLastUsedAt.set(project.slug, Date.now());
  return { name, mode: 'dev' };
}

/** Tracked dev containers that still run; one that exited on its own (AutoRemove) is forgotten and frees its slot. */
async function runningDevSlots(): Promise<number> {
  for (const slug of [...devLastUsedAt.keys()]) {
    const info = await docker
      .getContainer(devName(slug))
      .inspect()
      .catch(() => null);
    if (!info?.State.Running) await removeDevContainer(slug);
  }
  return devLastUsedAt.size;
}

/** Stops dev containers idle for more than 10 minutes. Returns the slugs it stopped. */
export async function reapIdle(now = Date.now()): Promise<string[]> {
  const idle = [...devLastUsedAt]
    .filter(([, t]) => now - t > DEV_CONTAINER_IDLE_MS)
    .map(([slug]) => slug);
  for (const slug of idle) await removeDevContainer(slug);
  return idle;
}

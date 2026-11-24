import path from 'node:path';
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

function hardenedHostConfig(
  dir: string,
  networkMode: string,
  memoryBytes: number,
): Docker.HostConfig {
  return {
    Binds: [`${path.posix.join(env.WORKSPACES_HOST_DIR, dir)}:/workspace:rw`],
    ReadonlyRootfs: true,
    Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=256m' },
    CapDrop: ['ALL'],
    SecurityOpt: ['no-new-privileges'],
    NetworkMode: networkMode,
    Memory: memoryBytes,
    MemorySwap: memoryBytes,
    PidsLimit: 256,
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

export async function runOneShot(opts: {
  projectId: string;
  slug: string;
  kitVersion: string;
  /** Mounted at /workspace; relative to WORKSPACES_DIR. */
  dir: string;
  cmd: string[];
  memoryBytes: number;
  timeoutMs: number;
}): Promise<{ exitCode: number; output: string }> {
  assertMountDir(opts.slug, opts.dir);
  const base = await baseContainer(
    { id: opts.projectId, slug: opts.slug, kitVersion: opts.kitVersion },
    'oneshot',
  );
  return inBuildSlot(async () => {
    const container = await docker.createContainer({
      ...base,
      Cmd: opts.cmd,
      Tty: true, // merges stdout/stderr into one un-multiplexed log
      HostConfig: hardenedHostConfig(opts.dir, 'none', opts.memoryBytes),
    });
    try {
      await container.start();
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<'timeout'>(
        (r) => (timer = setTimeout(() => r('timeout'), opts.timeoutMs)),
      );
      const result = await Promise.race([
        container.wait() as Promise<{ StatusCode: number }>,
        timedOut,
      ]);
      clearTimeout(timer);
      if (result === 'timeout') await container.kill().catch(() => undefined);
      const logs = (await container.logs({ stdout: true, stderr: true })).toString('utf8');
      const output = logs.length > MAX_OUTPUT ? logs.slice(-MAX_OUTPUT) : logs;
      return result === 'timeout'
        ? { exitCode: 124, output: `${output}\n[timed out after ${opts.timeoutMs} ms]` }
        : { exitCode: result.StatusCode, output };
    } finally {
      await container.remove({ force: true }).catch(() => undefined);
    }
  });
}

const devLastUsedAt = new Map<string, number>();

const devName = (slug: string) => `pf-dev-${slug}`;

export async function syncDevContainers(): Promise<void> {
  const list = await docker.listContainers({ filters: { label: [`${LABEL.kind}=dev`] } });
  devLastUsedAt.clear();
  // shortcut: last use is unknown after a worker restart, so running containers count as just used; fine while restarts are rare.
  for (const c of list) {
    const slug = c.Labels[LABEL.slug];
    if (slug && c.State === 'running') devLastUsedAt.set(slug, Date.now());
  }
}

async function removeDevContainer(slug: string) {
  devLastUsedAt.delete(slug);
  await docker
    .getContainer(devName(slug))
    .remove({ force: true })
    .catch((err: { statusCode?: number }) => {
      if (err.statusCode !== 404) throw err;
    });
}

export async function startDevContainer(project: {
  id: string;
  slug: string;
  kitVersion: string;
}): Promise<{ name: string }> {
  assertSlug(project.slug);
  const base = await baseContainer(project, 'dev');
  const name = devName(project.slug);
  const existing = await docker
    .getContainer(name)
    .inspect()
    .catch(() => null);
  if (existing?.State.Running) {
    devLastUsedAt.set(project.slug, Date.now());
    return { name };
  }
  if (existing) await removeDevContainer(project.slug);

  while (devLastUsedAt.size >= env.MAX_DEV_CONTAINERS) {
    const [lru] = [...devLastUsedAt].sort((a, b) => a[1] - b[1])[0]!;
    await removeDevContainer(lru);
  }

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
      ...hardenedHostConfig(project.slug, env.PROJECTS_NETWORK, DEV_MEMORY),
      AutoRemove: true,
    },
  });
  await container.start();
  devLastUsedAt.set(project.slug, Date.now());
  return { name };
}

/** Stops dev containers idle for more than 10 minutes. Returns the slugs it stopped. */
export async function reapIdle(now = Date.now()): Promise<string[]> {
  const idle = [...devLastUsedAt]
    .filter(([, t]) => now - t > DEV_CONTAINER_IDLE_MS)
    .map(([slug]) => slug);
  for (const slug of idle) await removeDevContainer(slug);
  return idle;
}

// Container hardening check (P10.4). Starts a dev container and two one-shot containers through
// the worker's own code (startDevContainer, runOneShot), checks each with `docker inspect` and a
// probe run inside it, and proves a dev container reaches neither Postgres nor the internet.
//
// Run (manual step, needs Docker plus `lp-runtime:<kit>` and `${INTAKE_IMAGE}` built locally):
//   pnpm --filter @page-flow/worker build
//   node --env-file=.env.example apps/worker/dist/smoke/container-inspect.js
// DOCKER_HOST defaults to the local socket. It prints `container inspect skipped` and exits 0 when
// Docker is not reachable, and exits 1 on any failed check.
import { randomUUID } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type Docker from 'dockerode';
import {
  checkInspect,
  checkProbe,
  parseProbe,
  probeScript,
  type Expectation,
  type Inspected,
} from './container-checks.js';

const REPO = path.resolve(import.meta.dirname, '../../../..');
// Planted in the worker's own env: a container that inherited it would fail the env checks.
const CANARIES = {
  ANTHROPIC_API_KEY: 'sk-ant-pf-inspect-canary',
  OPENAI_API_KEY: 'sk-pf-inspect-canary',
  GITHUB_APP_PRIVATE_KEY: 'pf-inspect-canary',
};

type Report = { name: string; inspect?: Inspected; failures: string[]; notes: string[] };

async function main(): Promise<number> {
  const tmp = await mkdtemp(path.join(tmpdir(), 'pf-inspect-'));
  await chmod(tmp, 0o755);
  const kitVersion =
    process.env.KIT_VERSION ??
    (JSON.parse(await readFile(path.join(REPO, 'infra/kits.json'), 'utf8')) as { current: string })
      .current;
  const workspaces = path.join(tmp, 'workspaces');
  const kits = path.join(tmp, 'kits');
  await mkdir(workspaces, { mode: 0o755 });
  await mkdir(path.join(kits, kitVersion), { recursive: true });
  const fixture = path.join(REPO, 'infra/lp-runtime/fixture-kit/catalog.json');
  const fromEnv =
    process.env.KITS_DIR && path.join(process.env.KITS_DIR, kitVersion, 'catalog.json');
  const catalog = fromEnv && (await stat(fromEnv).catch(() => null)) ? fromEnv : fixture;
  await cp(catalog, path.join(kits, kitVersion, 'catalog.json'));
  Object.assign(process.env, CANARIES, {
    DOCKER_HOST: process.env.DOCKER_HOST || 'unix:///var/run/docker.sock',
    WORKSPACES_DIR: workspaces,
    WORKSPACES_HOST_DIR: workspaces,
    KITS_DIR: kits,
    PROJECTS_NETWORK: process.env.PROJECTS_NETWORK || 'page-flow_projects',
    MAX_DEV_CONTAINERS: '2',
  });

  const sandbox = await import('../sandbox/docker.js');
  const { docker } = sandbox;
  const { env } = await import('../env.js');
  try {
    await docker.ping();
  } catch {
    console.log(`container inspect skipped: Docker is not reachable at ${env.DOCKER_HOST}`);
    await rm(tmp, { recursive: true, force: true });
    return 0;
  }

  const runtime = `${env.LP_RUNTIME_IMAGE}:${kitVersion}`;
  const imageEnv = new Map<string, string[]>();
  for (const image of [runtime, env.INTAKE_IMAGE]) {
    const info = await docker
      .getImage(image)
      .inspect()
      .catch(() => null);
    if (!info) {
      console.error(
        `image ${image} is missing; build it first (README: "Container hardening check")`,
      );
      return 1;
    }
    imageEnv.set(image, info.Config.Env ?? []);
  }

  const cleanup: (() => Promise<unknown>)[] = [() => rm(tmp, { recursive: true, force: true })];
  const reports: Report[] = [];
  const suffix = randomUUID().slice(0, 6);

  // Inspect every container the worker creates just before the worker removes it.
  const captured = new Map<string, Inspected>();
  const create = docker.createContainer.bind(docker);
  docker.createContainer = (async (opts: Docker.ContainerCreateOptions) => {
    const c = await create(opts);
    const remove = c.remove.bind(c);
    c.remove = (async (o?: object) => {
      captured.set(opts.Image ?? '', (await c.inspect()) as unknown as Inspected);
      return remove(o);
    }) as typeof c.remove;
    return c;
  }) as typeof docker.createContainer;

  try {
    // The internal projects network: compose creates it; a bare Docker host gets a temporary one.
    let projects = await docker
      .getNetwork(env.PROJECTS_NETWORK)
      .inspect()
      .catch(() => null);
    if (!projects) {
      await docker.createNetwork({ Name: env.PROJECTS_NETWORK, Internal: true });
      cleanup.push(() => docker.getNetwork(env.PROJECTS_NETWORK).remove());
      projects = await docker.getNetwork(env.PROJECTS_NETWORK).inspect();
    }
    const netReport: Report = { name: `network ${env.PROJECTS_NETWORK}`, failures: [], notes: [] };
    if (projects.Internal !== true) netReport.failures.push('network is not internal');
    netReport.notes.push(`Internal=${projects.Internal}`);
    reports.push(netReport);

    // A Postgres stand-in on a separate network named like compose's `backend`, plus the real
    // compose Postgres when one is running.
    const backend = `pf-inspect-backend-${suffix}`;
    await docker.createNetwork({ Name: backend });
    cleanup.push(() => docker.getNetwork(backend).remove());
    const pg = await docker.createContainer({
      Image: runtime,
      name: `pf-inspect-pg-${suffix}`,
      User: '1000:1000',
      Cmd: ['node', '-e', "require('node:net').createServer((s) => s.end()).listen(5432)"],
      HostConfig: { NetworkMode: backend },
      NetworkingConfig: { EndpointsConfig: { [backend]: { Aliases: ['postgres'] } } },
    });
    cleanup.push(() => pg.remove({ force: true }));
    await pg.start();
    const pgIp = (await pg.inspect()).NetworkSettings.Networks[backend]!.IPAddress;
    const targets: Record<string, [string, number]> = {
      'postgres (by name)': ['postgres', 5432],
      'postgres stand-in (by IP)': [pgIp, 5432],
      'internet 1.1.1.1:443': ['1.1.1.1', 443],
      'internet example.com:443': ['example.com', 443],
    };
    // Positive control: from its own network the stand-in answers, so "unreachable" below means something.
    const control = await docker.createContainer({
      Image: runtime,
      User: '1000:1000',
      Cmd: ['node', '-e', probeScript({ standIn: [pgIp, 5432] })],
      Tty: true,
      HostConfig: { NetworkMode: backend },
    });
    cleanup.push(() => control.remove({ force: true }));
    await control.start();
    await control.wait();
    const controlProbe = parseProbe(
      (await control.logs({ stdout: true, stderr: true })).toString(),
    );
    const controlReport: Report = {
      name: 'positive control (backend network)',
      failures: [],
      notes: [],
    };
    if (controlProbe?.tcp.standIn !== 'open')
      controlReport.failures.push(
        `stand-in not reachable from its own network: ${controlProbe?.tcp.standIn}`,
      );
    else
      controlReport.notes.push(`postgres stand-in ${pgIp}:5432 is open from the backend network`);
    reports.push(controlReport);

    const realPg = await docker.listContainers({
      filters: { label: ['com.docker.compose.service=postgres'] },
    });
    for (const c of realPg) {
      for (const [net, n] of Object.entries(c.NetworkSettings.Networks)) {
        if (n.IPAddress) targets[`compose postgres on ${net}`] = [n.IPAddress, 5432];
      }
    }

    // Dev container, started exactly as sandbox-start does, serving the real project template.
    const project = { id: randomUUID(), slug: `pf-inspect-${suffix}`, kitVersion };
    const ws = path.join(workspaces, project.slug);
    await cp(path.join(REPO, 'infra/project-template'), ws, { recursive: true });
    await writeFile(path.join(ws, 'src/theme.css'), '@theme {}\n');
    await chmodTree(ws);
    const { name } = await sandbox.startDevContainer(project);
    cleanup.push(() => docker.getContainer(name).remove({ force: true }));
    const dev = docker.getContainer(name);
    await waitRunning(dev);
    const devReport: Report = { name: `dev container ${name}`, failures: [], notes: [] };
    devReport.inspect = (await dev.inspect()) as unknown as Inspected;
    devReport.failures.push(
      ...checkInspect(devReport.inspect, imageEnv.get(runtime)!, {
        networks: [env.PROJECTS_NETWORK],
        env: ['HOME=/tmp', 'CI=1'],
        workspace: 'ro',
      }),
    );
    const probe = parseProbe(await execIn(dev, ['node', '-e', probeScript(targets)]));
    if (!probe) devReport.failures.push('probe printed nothing');
    else {
      devReport.failures.push(...checkProbe(probe));
      devReport.notes.push(`probe: ${JSON.stringify(probe)}`);
    }
    reports.push(devReport);

    // Kit one-shot (checks and builds), through runOneShot; the probe is its command.
    const kitShot = await sandbox.runOneShot({
      projectId: project.id,
      slug: project.slug,
      kitVersion,
      dir: project.slug,
      readOnly: true,
      cmd: ['node', '-e', probeScript(targets)],
      memoryBytes: 256 * 1024 ** 2,
      timeoutMs: 60_000,
    });
    reports.push(
      shotReport('kit one-shot', captured.get(runtime), imageEnv.get(runtime)!, kitShot.output, {
        networks: ['none'],
        env: ['HOME=/tmp', 'CI=1'],
        workspace: 'ro',
      }),
    );

    // Intake one-shot. Its entrypoint is fixed, so only inspect output can be judged.
    await sandbox.runOneShot({
      projectId: project.id,
      image: env.INTAKE_IMAGE,
      cmd: ['parse'],
      readOnlyBinds: [],
      memoryBytes: 256 * 1024 ** 2,
      timeoutMs: 30_000,
      maxStdoutBytes: 4096,
    });
    const intake = shotReport(
      `intake one-shot (${env.INTAKE_IMAGE})`,
      captured.get(env.INTAKE_IMAGE),
      imageEnv.get(env.INTAKE_IMAGE)!,
      null,
      { networks: ['none'], env: ['HOME=/tmp'] },
    );
    intake.notes.push('fixed entrypoint: no in-container probe, HostConfig checked');
    reports.push(intake);
  } finally {
    // Last in, first out: containers go before the networks they are attached to.
    for (const c of cleanup.reverse()) await c().catch(() => undefined);
  }

  let failed = 0;
  for (const r of reports) {
    console.log(`\n== ${r.name}`);
    if (r.inspect) console.log(summary(r.inspect));
    for (const n of r.notes) console.log(`   ${n}`);
    if (r.failures.length) {
      failed += r.failures.length;
      for (const f of r.failures) console.log(`   FAIL ${f}`);
    } else console.log('   PASS');
  }
  console.log(
    failed ? `\ncontainer inspect: ${failed} failure(s)` : '\ncontainer inspect: all checks passed',
  );
  return failed ? 1 : 0;
}

function shotReport(
  name: string,
  inspect: Inspected | undefined,
  imageEnv: string[],
  output: string | null,
  want: Expectation,
): Report {
  const r: Report = { name, inspect, failures: [], notes: [] };
  if (!inspect) {
    r.failures.push('container was not created');
    return r;
  }
  r.failures.push(...checkInspect(inspect, imageEnv, want));
  if (output !== null) {
    const probe = parseProbe(output);
    if (!probe) r.failures.push('probe printed nothing');
    else {
      r.failures.push(...checkProbe(probe));
      r.notes.push(`probe: ${JSON.stringify(probe)}`);
    }
  }
  return r;
}

/** Env as names only: values are never printed. */
function summary(c: Inspected): string {
  const h = c.HostConfig;
  const envNames = (c.Config.Env ?? []).map((e) => e.split('=')[0]).join(',');
  return [
    `   User=${c.Config.User} ReadonlyRootfs=${h.ReadonlyRootfs} CapDrop=${(h.CapDrop ?? []).join(',')} SecurityOpt=${(h.SecurityOpt ?? []).join(',')}`,
    `   NetworkMode=${h.NetworkMode} Memory=${h.Memory} MemorySwap=${h.MemorySwap} PidsLimit=${h.PidsLimit}`,
    `   Env names=${envNames}`,
  ].join('\n');
}

async function chmodTree(dir: string) {
  const { readdir } = await import('node:fs/promises');
  await chmod(dir, 0o777);
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await chmodTree(p);
    else await chmod(p, 0o666);
  }
}

async function waitRunning(c: Docker.Container) {
  for (let i = 0; i < 40; i++) {
    const s = await c.inspect().catch(() => null);
    if (s?.State.Running) return;
    if (s && !s.State.Running && s.State.Status === 'exited')
      throw new Error('dev container exited');
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('dev container did not start');
}

async function execIn(c: Docker.Container, cmd: string[]): Promise<string> {
  const exec = await c.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
  const stream = await exec.start({ hijack: true, stdin: false });
  const out = new PassThrough();
  let text = '';
  out.on('data', (d: Buffer) => (text += d.toString('utf8')));
  c.modem.demuxStream(stream, out, out);
  await new Promise<void>((r) => stream.on('end', () => r()));
  return text;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error('container inspect failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  },
);

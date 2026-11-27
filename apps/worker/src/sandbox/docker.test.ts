import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { assertMountDir, runOneShot, startDevContainer, syncDevContainers } from './docker.js';

const fake = vi.hoisted(() => ({
  createContainer: vi.fn(),
  getContainer: vi.fn(),
  listContainers: vi.fn(),
  // Test frames carry a 1-byte channel prefix (1 stdout, 2 stderr) instead of Docker's 8-byte header.
  modem: {
    demuxStream: (
      s: NodeJS.ReadableStream,
      out: NodeJS.WritableStream,
      err: NodeJS.WritableStream,
    ) => s.on('data', (c: Buffer) => (c[0] === 2 ? err : out).write(c.subarray(1))),
  },
}));

vi.mock('dockerode', () => ({
  default: class {
    createContainer = fake.createContainer;
    getContainer = fake.getContainer;
    listContainers = fake.listContainers;
    modem = fake.modem;
  },
}));

vi.mock('../env.js', () => ({
  env: {
    DOCKER_HOST: 'unix:///var/run/docker.sock',
    KITS_DIR: fileURLToPath(new URL('../kit/test-kits', import.meta.url)),
    LP_RUNTIME_IMAGE: 'lp-runtime',
    WORKSPACES_HOST_DIR: '/srv/workspaces',
    PROJECTS_NETWORK: 'projects',
    MAX_DEV_CONTAINERS: 2,
  },
}));

describe('assertMountDir', () => {
  const job = randomUUID();

  it.each(['shop', `.builds/shop/3-${job}`])('accepts %s', (dir) => {
    expect(() => assertMountDir('shop', dir)).not.toThrow();
  });

  it.each([
    '.',
    '',
    '..',
    '../shop',
    '.builds',
    '.builds/shop',
    '.builds/shop/3',
    `.builds/shop/3-${job}/..`,
    `.builds/other/3-${job}`,
    'other',
    'shop/src',
    '/srv/workspaces/shop',
  ])('rejects %j', (dir) => {
    expect(() => assertMountDir('shop', dir)).toThrow(/invalid mount dir/);
  });

  it('rejects a bad slug', () => {
    expect(() => assertMountDir('..', '..')).toThrow(/invalid slug/);
  });
});

describe('kit version and image', () => {
  const container = {
    start: vi.fn(async () => undefined),
    wait: vi.fn(async () => ({ StatusCode: 0 })),
    logs: vi.fn(async () => Buffer.from('ok')),
    remove: vi.fn(async () => undefined),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    fake.createContainer.mockResolvedValue(container);
    fake.getContainer.mockReturnValue({ inspect: async () => Promise.reject(new Error('404')) });
  });

  const oneShot = (kitVersion: string) =>
    runOneShot({
      projectId: randomUUID(),
      slug: 'shop',
      kitVersion,
      dir: 'shop',
      readOnly: true,
      cmd: ['pnpm', 'build'],
      memoryBytes: 1,
      timeoutMs: 10_000,
    });

  it.each(['latest', '../x', '1.2.3'])(
    'rejects kit version %j before any Docker call',
    async (kitVersion) => {
      await expect(
        startDevContainer({ id: randomUUID(), slug: 'shop', kitVersion }),
      ).rejects.toThrow(/kit version/);
      await expect(oneShot(kitVersion)).rejects.toThrow(/kit version/);
      expect(fake.getContainer).not.toHaveBeenCalled();
      expect(fake.createContainer).not.toHaveBeenCalled();
      expect(fake.listContainers).not.toHaveBeenCalled();
    },
  );

  it("runs the dev container from the project's kit version with the runner config loader", async () => {
    await startDevContainer({ id: randomUUID(), slug: 'shop', kitVersion: '0.0.0-fixture' });
    const [opts] = fake.createContainer.mock.calls[0]!;
    expect(opts.Image).toBe('lp-runtime:0.0.0-fixture');
    expect(opts.Cmd.join(' ')).toContain('--configLoader runner');
  });

  it('mounts the live workspace read-only in the dev container, with capped logs (P10.7 F1, F3)', async () => {
    await startDevContainer({ id: randomUUID(), slug: 'shop', kitVersion: '0.0.0-fixture' });
    const [opts] = fake.createContainer.mock.calls[0]!;
    expect(opts.HostConfig.Binds).toEqual(['/srv/workspaces/shop:/workspace:ro']);
    expect(opts.HostConfig.LogConfig).toEqual({
      Type: 'local',
      Config: { 'max-size': '1m', 'max-file': '1', compress: 'false' },
    });
  });

  it('refuses a writable mount of the live workspace for a one-shot', async () => {
    await expect(
      runOneShot({
        projectId: randomUUID(),
        slug: 'shop',
        kitVersion: '0.0.0-fixture',
        dir: 'shop',
        cmd: ['pnpm', 'build'],
        memoryBytes: 1,
        timeoutMs: 10_000,
      }),
    ).rejects.toThrow(/read-only/);
    expect(fake.createContainer).not.toHaveBeenCalled();
  });

  it('mounts a build directory writable and the live workspace read-only for one-shots', async () => {
    const dir = `.builds/shop/3-${randomUUID()}`;
    await runOneShot({
      projectId: randomUUID(),
      slug: 'shop',
      kitVersion: '0.0.0-fixture',
      dir,
      cmd: ['pnpm', 'build'],
      memoryBytes: 1,
      timeoutMs: 10_000,
    });
    await oneShot('0.0.0-fixture');
    const [build, live] = fake.createContainer.mock.calls.map((c) => c[0].HostConfig);
    expect(build.Binds).toEqual([`/srv/workspaces/${dir}:/workspace:rw`]);
    expect(live.Binds).toEqual(['/srv/workspaces/shop:/workspace:ro']);
    expect(build.LogConfig.Config['max-size']).toBe('1m');
  });

  it("runs a one-shot from the project's kit version", async () => {
    expect(await oneShot('0.0.0-fixture')).toEqual({ exitCode: 0, output: 'ok' });
    expect(fake.createContainer.mock.calls[0]![0].Image).toBe('lp-runtime:0.0.0-fixture');
  });

  it('kills a running one-shot as soon as its signal aborts', async () => {
    const ac = new AbortController();
    const kill = vi.fn(async () => undefined);
    fake.createContainer.mockResolvedValue({
      ...container,
      kill,
      start: vi.fn(async () => setTimeout(() => ac.abort(), 5)),
      wait: () => new Promise(() => undefined),
    });
    const r = await runOneShot({
      projectId: randomUUID(),
      slug: 'shop',
      kitVersion: '0.0.0-fixture',
      dir: 'shop',
      readOnly: true,
      cmd: ['pnpm', 'build'],
      memoryBytes: 1,
      // Far beyond the test timeout: only the abort can end the wait.
      timeoutMs: 600_000,
      signal: ac.signal,
    });
    expect(r.exitCode).toBe(124);
    expect(kill).toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalled();
  });
});

describe('image one-shot', () => {
  const setup = (chunks: [1 | 2, string][], wait: () => Promise<{ StatusCode: number }>) => {
    const s = new PassThrough();
    const write = () => {
      for (const [ch, text] of chunks)
        s.write(Buffer.concat([Buffer.from([ch]), Buffer.from(text)]));
      s.end();
    };
    const container = {
      attach: vi.fn(async () => s),
      start: vi.fn(async () => void setImmediate(write)),
      wait: vi.fn(wait),
      kill: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    };
    fake.createContainer.mockResolvedValue(container);
    return container;
  };

  const run = (over: Partial<{ maxStdoutBytes: number; timeoutMs: number }> = {}) =>
    runOneShot({
      projectId: randomUUID(),
      image: 'page-flow-intake:latest',
      cmd: ['parse', 'x'],
      readOnlyBinds: [['/srv/assets/raw/p/a.pdf', '/in/a']],
      memoryBytes: 256 * 1024 ** 2,
      timeoutMs: 10_000,
      maxStdoutBytes: 1000,
      ...over,
    });

  beforeEach(() => vi.clearAllMocks());

  it('runs hardened: no network, read-only rootfs and binds, no env secrets, caps, non-root', async () => {
    setup([[1, '[]']], async () => ({ StatusCode: 0 }));
    expect(await run()).toEqual({ exitCode: 0, output: '', stdout: '[]' });
    const [opts] = fake.createContainer.mock.calls[0]!;
    expect(opts).toMatchObject({
      Image: 'page-flow-intake:latest',
      Cmd: ['parse', 'x'],
      User: '1000:1000',
      Env: ['HOME=/tmp'],
      Tty: false,
      Labels: { 'page-flow.kind': 'oneshot' },
      HostConfig: {
        NetworkMode: 'none',
        ReadonlyRootfs: true,
        Mounts: [
          { Type: 'bind', Source: '/srv/assets/raw/p/a.pdf', Target: '/in/a', ReadOnly: true },
        ],
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        Memory: 256 * 1024 ** 2,
        MemorySwap: 256 * 1024 ** 2,
      },
    });
    expect(opts.HostConfig.PidsLimit).toBeGreaterThan(0);
    expect(Object.keys(opts.HostConfig.Tmpfs)).toEqual(['/tmp']);
    // Binds would let Docker create a directory at a missing source path.
    expect(opts.HostConfig.Binds).toBeUndefined();
  });

  it('adds the one writable bind after the read-only ones', async () => {
    setup([[1, '{}']], async () => ({ StatusCode: 0 }));
    await runOneShot({
      projectId: randomUUID(),
      image: 'page-flow-intake:latest',
      cmd: ['process'],
      readOnlyBinds: [['/srv/assets/raw/p/a.png', '/in/source']],
      writableBind: ['/srv/assets/processed/p', '/out'],
      memoryBytes: 1,
      timeoutMs: 10_000,
      maxStdoutBytes: 1000,
    });
    expect(fake.createContainer.mock.calls[0]![0].HostConfig.Mounts).toEqual([
      { Type: 'bind', Source: '/srv/assets/raw/p/a.png', Target: '/in/source', ReadOnly: true },
      { Type: 'bind', Source: '/srv/assets/processed/p', Target: '/out', ReadOnly: false },
    ]);
  });

  it('keeps stderr out of stdout', async () => {
    setup(
      [
        [2, 'warn'],
        [1, '{"a":'],
        [1, '1}'],
      ],
      async () => ({ StatusCode: 0 }),
    );
    expect(await run()).toEqual({ exitCode: 0, output: 'warn', stdout: '{"a":1}' });
  });

  it('kills the container and drops stdout over the cap', async () => {
    const c = setup([[1, 'x'.repeat(1001)]], async () => ({ StatusCode: 137 }));
    const r = await run();
    expect(r.stdout).toBeNull();
    expect(c.kill).toHaveBeenCalled();
  });

  it('reports a timeout as exit 124 and kills the container', async () => {
    const c = setup([], () => new Promise(() => undefined));
    const r = await run({ timeoutMs: 20 });
    expect(r.exitCode).toBe(124);
    expect(r.output).toMatch(/timed out after 20 ms/);
    expect(c.kill).toHaveBeenCalled();
    expect(c.remove).toHaveBeenCalled();
  });
});

describe('syncDevContainers', () => {
  beforeEach(() => vi.clearAllMocks());

  it('removes dev containers that still mount the workspace writable (P10.7)', async () => {
    const remove = vi.fn(async () => undefined);
    fake.getContainer.mockReturnValue({ remove });
    fake.listContainers.mockResolvedValue([
      {
        Id: 'old',
        State: 'running',
        Labels: { 'page-flow.slug': 'old' },
        Mounts: [{ Destination: '/workspace', RW: true }],
      },
      {
        Id: 'new',
        State: 'running',
        Labels: { 'page-flow.slug': 'new' },
        Mounts: [{ Destination: '/workspace', RW: false }],
      },
    ]);
    await syncDevContainers();
    expect(fake.getContainer).toHaveBeenCalledTimes(1);
    expect(fake.getContainer).toHaveBeenCalledWith('old');
    expect(remove).toHaveBeenCalledWith({ force: true });
  });
});

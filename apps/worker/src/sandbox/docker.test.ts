import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { assertMountDir, runOneShot, startDevContainer, syncDevContainers } from './docker.js';

const fake = vi.hoisted(() => ({
  createContainer: vi.fn(),
  getContainer: vi.fn(),
  listContainers: vi.fn(),
  listNetworks: vi.fn(),
  createNetwork: vi.fn(),
  getNetwork: vi.fn(),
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
    listNetworks = fake.listNetworks;
    createNetwork = fake.createNetwork;
    getNetwork = fake.getNetwork;
    modem = fake.modem;
  },
}));

vi.mock('../env.js', () => ({
  env: {
    DOCKER_HOST: 'unix:///var/run/docker.sock',
    KITS_DIR: fileURLToPath(new URL('../kit/test-kits', import.meta.url)),
    LP_RUNTIME_IMAGE: 'lp-runtime',
    WORKSPACES_HOST_DIR: '/srv/workspaces',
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

  const net = {
    inspect: vi.fn(async () => ({ Internal: true, Containers: {} as Record<string, unknown> })),
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    fake.listContainers.mockResolvedValue([]);
    fake.listNetworks.mockResolvedValue([]);
    await syncDevContainers(); // each test starts with no tracked dev container
    vi.clearAllMocks();
    fake.createContainer.mockResolvedValue(container);
    fake.getContainer.mockReturnValue({
      inspect: async () => Promise.reject(new Error('404')),
      remove: async () => undefined,
    });
    fake.getNetwork.mockReturnValue(net);
    fake.listContainers.mockResolvedValue([{ Id: 'gateway-id' }]);
    fake.createNetwork.mockResolvedValue({});
  });

  it('puts each dev container on its own internal network that only the gateway joins (P10.7 F4)', async () => {
    net.inspect.mockRejectedValueOnce(Object.assign(new Error('nf'), { statusCode: 404 }));
    await startDevContainer({ id: randomUUID(), slug: 'shop', kitVersion: '0.0.0-fixture' });
    expect(fake.createNetwork).toHaveBeenCalledWith(
      expect.objectContaining({ Name: 'pf-dev-shop', Internal: true }),
    );
    expect(fake.listContainers).toHaveBeenCalledWith({
      filters: {
        label: [
          'com.docker.compose.project=page-flow',
          'com.docker.compose.service=preview-gateway',
        ],
      },
    });
    expect(net.connect).toHaveBeenCalledWith({ Container: 'gateway-id' });
    expect(fake.createContainer.mock.calls[0]![0].HostConfig.NetworkMode).toBe('pf-dev-shop');
  });

  it('refuses a dev network of that name that is not internal', async () => {
    net.inspect.mockResolvedValueOnce({ Internal: false, Containers: {} });
    await expect(
      startDevContainer({ id: randomUUID(), slug: 'shop', kitVersion: '0.0.0-fixture' }),
    ).rejects.toThrow(/not internal/);
    expect(fake.createContainer).not.toHaveBeenCalled();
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
    fake.listNetworks.mockResolvedValue([]);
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

  it('removes dev networks whose container is gone', async () => {
    fake.listContainers.mockResolvedValue([
      { Id: 'a', State: 'running', Labels: { 'page-flow.slug': 'live' }, Mounts: [] },
    ]);
    fake.listNetworks.mockResolvedValue([
      { Labels: { 'page-flow.slug': 'live' } },
      { Labels: { 'page-flow.slug': 'gone' } },
    ]);
    const gone = {
      inspect: vi.fn(async () => ({ Internal: true, Containers: { gw: {} } })),
      disconnect: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    };
    fake.getNetwork.mockReturnValue(gone);
    await syncDevContainers();
    expect(fake.getNetwork).toHaveBeenCalledTimes(1);
    expect(fake.getNetwork).toHaveBeenCalledWith('pf-dev-gone');
    expect(gone.disconnect).toHaveBeenCalledWith({ Container: 'gw', Force: true });
    expect(gone.remove).toHaveBeenCalled();
  });
});

describe('dev slots (D26)', () => {
  const running = new Set<string>();
  const removed: string[] = [];
  const net = {
    inspect: vi.fn(async () => ({ Internal: true, Containers: {} as Record<string, unknown> })),
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  };
  const start = (slug: string) =>
    startDevContainer({ id: randomUUID(), slug, kitVersion: '0.0.0-fixture' });

  beforeEach(async () => {
    vi.clearAllMocks();
    running.clear();
    removed.length = 0;
    fake.getNetwork.mockReturnValue(net);
    fake.createNetwork.mockResolvedValue({});
    fake.listContainers.mockResolvedValue([]);
    fake.listNetworks.mockResolvedValue([]);
    await syncDevContainers(); // forgets containers tracked by earlier tests
    fake.getContainer.mockImplementation((name: string) => ({
      inspect: async () =>
        running.has(name) ? { State: { Running: true } } : Promise.reject(new Error('404')),
      remove: async () => {
        removed.push(name);
        running.delete(name);
      },
    }));
    fake.createContainer.mockImplementation(async (opts: { name: string }) => ({
      start: async () => void running.add(opts.name),
    }));
  });

  it('with MAX_DEV_CONTAINERS running, a third session gets the built preview and no container is removed', async () => {
    await expect(start('one')).resolves.toEqual({ name: 'pf-dev-one', mode: 'dev' });
    await expect(start('two')).resolves.toEqual({ name: 'pf-dev-two', mode: 'dev' });
    await expect(start('three')).resolves.toEqual({ name: 'pf-dev-three', mode: 'built' });
    expect(fake.createContainer).toHaveBeenCalledTimes(2);
    expect(removed).toEqual([]);
    expect(running).toEqual(new Set(['pf-dev-one', 'pf-dev-two']));
  });

  it('reuses a running container at the cap', async () => {
    await start('one');
    await start('two');
    await expect(start('one')).resolves.toEqual({ name: 'pf-dev-one', mode: 'dev' });
    expect(fake.createContainer).toHaveBeenCalledTimes(2);
    expect(removed).toEqual([]);
  });

  it('a container that exited on its own frees its slot', async () => {
    await start('one');
    await start('two');
    running.delete('pf-dev-one'); // AutoRemove after a crash
    await expect(start('three')).resolves.toEqual({ name: 'pf-dev-three', mode: 'dev' });
    expect(running).toEqual(new Set(['pf-dev-two', 'pf-dev-three']));
  });
});

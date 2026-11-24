import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { assertMountDir, runOneShot, startDevContainer } from './docker.js';

const fake = vi.hoisted(() => ({
  createContainer: vi.fn(),
  getContainer: vi.fn(),
  listContainers: vi.fn(),
}));

vi.mock('dockerode', () => ({
  default: class {
    createContainer = fake.createContainer;
    getContainer = fake.getContainer;
    listContainers = fake.listContainers;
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

  it("runs a one-shot from the project's kit version", async () => {
    expect(await oneShot('0.0.0-fixture')).toEqual({ exitCode: 0, output: 'ok' });
    expect(fake.createContainer.mock.calls[0]![0].Image).toBe('lp-runtime:0.0.0-fixture');
  });
});

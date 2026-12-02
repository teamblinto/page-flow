import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  checkInspect,
  checkProbe,
  parseProbe,
  probeScript,
  type Inspected,
  type Probe,
} from './container-checks.js';

const IMAGE_ENV = ['PATH=/usr/local/bin:/usr/bin', 'NODE_VERSION=24.0.0'];
const good = (): Inspected => ({
  Name: '/pf-dev-acme',
  Config: { User: '1000:1000', Env: [...IMAGE_ENV, 'HOME=/tmp', 'CI=1'] },
  HostConfig: {
    ReadonlyRootfs: true,
    CapDrop: ['ALL'],
    CapAdd: null,
    SecurityOpt: ['no-new-privileges'],
    NetworkMode: 'pf-dev-acme',
    Memory: 512 * 1024 ** 2,
    MemorySwap: 512 * 1024 ** 2,
    PidsLimit: 256,
    Binds: ['/srv/workspaces/acme:/workspace:ro'],
  },
});
const want = {
  networks: ['pf-dev-acme'],
  env: ['HOME=/tmp', 'CI=1'],
  workspace: 'ro' as const,
};

describe('checkInspect', () => {
  it('passes the worker’s hardened config', () => {
    expect(checkInspect(good(), IMAGE_ENV, want)).toEqual([]);
  });

  it.each<[string, (c: Inspected) => void, RegExp]>([
    ['root user', (c) => (c.Config.User = '0:0'), /root/],
    ['no user', (c) => (c.Config.User = ''), /root/],
    ['writable root', (c) => (c.HostConfig.ReadonlyRootfs = false), /writable/],
    ['caps kept', (c) => (c.HostConfig.CapDrop = []), /CapDrop/],
    ['caps added', (c) => (c.HostConfig.CapAdd = ['NET_ADMIN']), /CapAdd/],
    ['privileged', (c) => (c.HostConfig.Privileged = true), /privileged/],
    ['new privileges', (c) => (c.HostConfig.SecurityOpt = []), /no-new-privileges/],
    ['no memory cap', (c) => (c.HostConfig.Memory = 0), /memory/],
    ['swap', (c) => (c.HostConfig.MemorySwap = -1), /swap/],
    ['no PID cap', (c) => (c.HostConfig.PidsLimit = 0), /PID/],
    ['bridge network', (c) => (c.HostConfig.NetworkMode = 'bridge'), /network/],
    ['host network', (c) => (c.HostConfig.NetworkMode = 'host'), /network/],
    ['host ports', (c) => (c.HostConfig.PortBindings = { '5173/tcp': [{}] }), /ports/],
    [
      'a writable live workspace',
      (c) => (c.HostConfig.Binds = ['/srv/workspaces/acme:/workspace:rw']),
      /mounted rw, not ro/,
    ],
    ['docker socket', (c) => c.HostConfig.Binds!.push('/var/run/docker.sock:/s'), /socket/],
    ['an extra env var', (c) => c.Config.Env!.push('DEBUG=1'), /unexpected env: DEBUG/],
    ['a provider key', (c) => c.Config.Env!.push('ANTHROPIC_API_KEY=sk'), /ANTHROPIC_API_KEY/],
    ['a DB url', (c) => c.Config.Env!.push('DATABASE_URL=postgres://x'), /DATABASE_URL/],
  ])('fails on %s', (_label, mutate, msg) => {
    const c = good();
    mutate(c);
    const failures = checkInspect(c, IMAGE_ENV, want);
    expect(failures.join('\n')).toMatch(msg);
    // Names only: a failure line never echoes an env value.
    expect(failures.join('\n')).not.toMatch(/sk$|postgres:\/\//);
  });
});

describe('checkProbe', () => {
  const ok: Probe = {
    uid: 1000,
    capEff: '0000000000000000',
    noNewPrivs: '1',
    rootWrite: 'EROFS',
    dns: 'EAI_AGAIN',
    tcp: { postgres: 'ENOTFOUND', internet: 'ENETUNREACH' },
  };
  it('passes a locked-down container', () => expect(checkProbe(ok)).toEqual([]));
  it.each<[string, Partial<Probe>]>([
    ['root', { uid: 0 }],
    ['capabilities', { capEff: '00000000a80425fb' }],
    ['new privileges', { noNewPrivs: '0' }],
    ['root write', { rootWrite: 'ok' }],
    ['DNS', { dns: 'resolved' }],
    ['Postgres reachable', { tcp: { postgres: 'open' } }],
  ])('fails on %s', (_l, over) => expect(checkProbe({ ...ok, ...over })).not.toEqual([]));
});

describe('probeScript', () => {
  // The probe reads /proc, so it only runs where the containers do.
  it.skipIf(process.platform !== 'linux')('runs under node and prints a parseable probe', () => {
    const out = execFileSync(process.execPath, ['-e', probeScript({ closed: ['127.0.0.1', 1] })], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    const p = parseProbe(out);
    expect(p).not.toBeNull();
    expect(p!.tcp.closed).not.toBe('open');
    expect(typeof p!.uid).toBe('number');
    expect(p!.capEff).toMatch(/^[0-9a-f]+$/);
  });
});

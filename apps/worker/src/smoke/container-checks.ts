// Pure checks over `docker inspect` output and an in-container probe (P10.4). No Docker here, so
// the rules are unit-tested; container-inspect.ts feeds them real containers.

/** The subset of `docker inspect` we judge. */
export type Inspected = {
  Name: string;
  Config: { User?: string; Env?: string[] | null; Labels?: Record<string, string> | null };
  HostConfig: {
    ReadonlyRootfs?: boolean;
    CapDrop?: string[] | null;
    CapAdd?: string[] | null;
    SecurityOpt?: string[] | null;
    Privileged?: boolean;
    NetworkMode?: string;
    Memory?: number;
    MemorySwap?: number;
    PidsLimit?: number | null;
    Binds?: string[] | null;
    PortBindings?: Record<string, unknown> | null;
  };
};

export type Expectation = {
  /** Allowed NetworkMode values, e.g. ['none'] or ['pf-dev-acme']. */
  networks: string[];
  /** Env the worker sets, beyond the image's own Env. Anything else fails. */
  env: string[];
  /** How /workspace must be mounted: the live workspace read-only (P10.7 F1), a build directory writable. */
  workspace?: 'ro' | 'rw';
};

export type Probe = {
  uid: number;
  capEff: string;
  noNewPrivs: string;
  rootWrite: string;
  /** Absent in probes from before P10.7. */
  workspaceWrite?: string;
  dns: string;
  tcp: Record<string, string>;
};

const SECRET_NAME = /KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|DATABASE_URL|PRIVATE/i;

/** Every rule a project or intake container must meet; returns the failures (empty = pass). */
export function checkInspect(c: Inspected, imageEnv: string[], want: Expectation): string[] {
  const f: string[] = [];
  const h = c.HostConfig;
  const user = c.Config.User ?? '';
  const uid = user.split(':')[0] ?? '';
  if (!uid || uid === '0' || uid === 'root') f.push(`runs as root (User=${JSON.stringify(user)})`);
  if (h.ReadonlyRootfs !== true) f.push('root filesystem is writable');
  if (!h.CapDrop?.map((x) => x.toUpperCase()).includes('ALL')) f.push('CapDrop lacks ALL');
  if (h.CapAdd?.length) f.push(`CapAdd is not empty: ${h.CapAdd.join(',')}`);
  if (h.Privileged) f.push('privileged');
  if (!h.SecurityOpt?.some((o) => /^no-new-privileges(:true)?$/.test(o)))
    f.push('no-new-privileges is not set');
  if (!h.Memory || h.Memory <= 0) f.push('no memory limit');
  else if (h.MemorySwap !== h.Memory) f.push('swap is not capped at the memory limit');
  if (!h.PidsLimit || h.PidsLimit <= 0) f.push('no PID limit');
  if (!want.networks.includes(h.NetworkMode ?? ''))
    f.push(`network ${h.NetworkMode} is not one of ${want.networks.join(', ')}`);
  if (h.PortBindings && Object.keys(h.PortBindings).length) f.push('publishes host ports');
  const own = new Set(imageEnv);
  const added = (c.Config.Env ?? []).filter((e) => !own.has(e));
  const extra = added.filter((e) => !want.env.includes(e));
  if (extra.length) f.push(`unexpected env: ${extra.map((e) => e.split('=')[0]).join(', ')}`);
  const secret = (c.Config.Env ?? []).filter((e) => SECRET_NAME.test(e.split('=')[0] ?? ''));
  if (secret.length) f.push(`secret-like env: ${secret.map((e) => e.split('=')[0]).join(', ')}`);
  for (const b of h.Binds ?? []) {
    if (/docker\.sock/.test(b)) f.push(`mounts the Docker socket: ${b}`);
  }
  if (want.workspace) {
    const ws = (h.Binds ?? []).find((b) => b.split(':')[1] === '/workspace');
    const mode = ws?.split(':')[2] ?? 'rw';
    if (ws && mode !== want.workspace)
      f.push(`/workspace is mounted ${mode}, not ${want.workspace}`);
  }
  return f;
}

/** Runtime evidence from inside the container: it must match the inspect output. */
export function checkProbe(p: Probe): string[] {
  const f: string[] = [];
  if (p.uid === 0) f.push('probe ran as uid 0');
  if (!/^0+$/.test(p.capEff)) f.push(`effective capabilities ${p.capEff}`);
  if (p.noNewPrivs !== '1') f.push('NoNewPrivs is not 1');
  if (p.rootWrite === 'ok') f.push('could write to /');
  if (p.workspaceWrite === 'ok')
    f.push('could write to /workspace (the live workspace is read-only)');
  if (p.dns === 'resolved') f.push('resolved an internet name');
  for (const [target, result] of Object.entries(p.tcp)) {
    if (result === 'open') f.push(`reached ${target}`);
  }
  return f;
}

/** Runs inside the container with `node -e`; prints `PFPROBE<json>`. */
export function probeScript(targets: Record<string, [string, number]>): string {
  return `
const net = require('node:net'), dns = require('node:dns').promises, fs = require('node:fs');
const tcp = (host, port) => new Promise((r) => {
  const s = net.connect({ host, port, timeout: 3000 });
  s.on('connect', () => { s.destroy(); r('open'); });
  s.on('timeout', () => { s.destroy(); r('timeout'); });
  s.on('error', (e) => r(e.code || 'error'));
});
(async () => {
  const st = fs.readFileSync('/proc/self/status', 'utf8');
  const field = (k) => (new RegExp('^' + k + ':\\\\s*(\\\\S+)', 'm').exec(st) || [])[1] || '';
  let rootWrite = 'ok';
  try { fs.writeFileSync('/pf-probe', 'x'); } catch (e) { rootWrite = e.code || 'error'; }
  let workspaceWrite = 'ok';
  try { fs.writeFileSync('/workspace/.pf-probe', 'x'); fs.unlinkSync('/workspace/.pf-probe'); } catch (e) { workspaceWrite = e.code || 'error'; }
  const dnsResult = await dns.lookup('example.com').then(() => 'resolved', (e) => e.code || 'error');
  const tcpOut = {};
  for (const [k, [h, p]] of Object.entries(${JSON.stringify(targets)})) tcpOut[k] = await tcp(h, p);
  console.log('PFPROBE' + JSON.stringify({ uid: process.getuid(), capEff: field('CapEff'),
    noNewPrivs: field('NoNewPrivs'), rootWrite, workspaceWrite, dns: dnsResult, tcp: tcpOut }));
})();`;
}

export function parseProbe(output: string): Probe | null {
  const line = output.split('\n').find((l) => l.includes('PFPROBE'));
  if (!line) return null;
  return JSON.parse(line.slice(line.indexOf('PFPROBE') + 'PFPROBE'.length)) as Probe;
}

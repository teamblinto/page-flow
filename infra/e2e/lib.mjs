// Shared helpers for the MVP-gate scripts (golden-path.mjs, drills.mjs). Node built-ins only.
// Runs on the host next to the compose stack: Postgres is reached with `docker compose exec`, the app
// and previews over HTTPS through Caddy. Never copied into an image (.dockerignore excludes infra/).
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import path from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { deflateSync } from 'node:zlib';

export const PREVIEW_COOKIE = '__Host-pf_preview';

/** `q('it''s')`: a SQL string literal. Only for values this script made or read back from the database. */
export const q = (v) => `'${String(v).replaceAll("'", "''")}'`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Common flags. `--compose` is the compose command (split on spaces), e.g.
 * "docker compose -p page-flow-e2e --env-file .env.e2e -f compose.yaml -f infra/e2e/compose.e2e.yaml".
 * `--local` trusts Caddy's internal CA and sends every host to 127.0.0.1 (no DNS for *.localhost needed).
 */
export function loadConfig(extraOptions = {}) {
  const { values } = parseArgs({
    options: {
      'env-file': { type: 'string', default: '.env' },
      compose: { type: 'string', default: process.env.PF_COMPOSE ?? 'docker compose' },
      local: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
      ...extraOptions,
    },
    allowPositionals: false,
  });
  const fileEnv = parseEnv(readFileSync(values['env-file'], 'utf8'));
  const need = (k) => {
    const v = fileEnv[k];
    if (!v) throw new Error(`${k} is not set in ${values['env-file']}`);
    return v;
  };
  const cfg = {
    flags: values,
    envFile: values['env-file'],
    compose: values.compose.split(/\s+/).filter(Boolean),
    appUrl: need('APP_URL').replace(/\/$/, ''),
    rootDomain: need('ROOT_DOMAIN'),
    authSecret: need('BETTER_AUTH_SECRET'),
    workspaceRule: need('GOOGLE_WORKSPACE_DOMAIN'),
    workspacesHostDir: fileEnv.WORKSPACES_HOST_DIR || '/srv/page-flow/workspaces',
    maxDevContainers: Number(fileEnv.MAX_DEV_CONTAINERS || 2),
    local: values.local,
    ca: undefined,
  };
  if (cfg.local)
    cfg.ca = compose(cfg, [
      'exec',
      '-T',
      'caddy',
      'cat',
      '/data/caddy/pki/authorities/local/root.crt',
    ]);
  return cfg;
}

// ---------------------------------------------------------------------------------------------
// docker compose and psql

export function compose(cfg, args, { input, allowFail = false } = {}) {
  const [cmd, ...pre] = cfg.compose;
  const r = spawnSync(cmd, [...pre, ...args], { input, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.error) throw r.error;
  if (r.status !== 0 && !allowFail)
    throw new Error(
      `${cfg.compose.join(' ')} ${args.join(' ')} exited ${r.status}: ${r.stderr.trim()}`,
    );
  return allowFail ? { status: r.status, stdout: r.stdout, stderr: r.stderr } : r.stdout;
}

/** Runs SQL in the compose Postgres; returns rows as arrays of strings (tab-separated, no header). */
export function psql(cfg, sql) {
  const out = compose(
    cfg,
    [
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'pageflow',
      '-d',
      'pageflow',
      '-qAt',
      '-F',
      '\t',
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      '-',
    ],
    { input: sql },
  );
  return out
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => l.split('\t'));
}
export const psqlValue = (cfg, sql) => psql(cfg, sql)[0]?.[0];

// ---------------------------------------------------------------------------------------------
// Session mint (local-only sign-in for a seeded Workspace user)

/** Email the Workspace rule allows: the rule itself when it is a full address, else e2e-<tag>@<domain>. */
export function workspaceEmail(cfg, tag = 'e2e') {
  return cfg.workspaceRule.includes('@') ? cfg.workspaceRule : `${tag}@${cfg.workspaceRule}`;
}

/**
 * Inserts (or reuses) the user and a fresh 1-day session, and returns the builder cookie that Better Auth
 * accepts: `<prefix>.session_token=<token>.<base64 HMAC-SHA256(secret, token)>`, URL-encoded.
 * Rows go in through SQL, so Better Auth's sign-in hooks do not run; the address must still pass the
 * Workspace rule so the gate exercises an account the app would admit.
 */
export function mintSession(cfg, { email, name }) {
  const userId = psqlValue(
    cfg,
    `insert into "user" (id, name, email, email_verified) values (${q(randomUUID())}, ${q(name)}, ${q(email)}, true)
     on conflict (email) do update set name = excluded.name returning id;`,
  );
  const token = randomBytes(24).toString('base64url');
  psql(
    cfg,
    `insert into session (id, token, user_id, expires_at, created_at, updated_at, user_agent)
     values (${q(randomUUID())}, ${q(token)}, ${q(userId)}, now() + interval '1 day', now(), now(), 'page-flow e2e');`,
  );
  const sig = createHmac('sha256', cfg.authSecret).update(token).digest('base64');
  const prefix = cfg.appUrl.startsWith('https://') ? '__Host-pf' : 'pf';
  return {
    userId,
    email,
    cookie: `${prefix}.session_token=${encodeURIComponent(`${token}.${sig}`)}`,
  };
}

// ---------------------------------------------------------------------------------------------
// HTTPS

/** One request, no redirects followed. Returns { status, headers, body: Buffer, text() , json() }. */
export function http(cfg, url, { method = 'GET', headers = {}, body, timeoutMs = 60_000 } = {}) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        method,
        host: cfg.local ? '127.0.0.1' : u.hostname,
        port: u.port || 443,
        servername: u.hostname,
        path: u.pathname + u.search,
        headers: {
          host: u.host,
          ...headers,
          ...(body ? { 'content-length': Buffer.byteLength(body) } : {}),
        },
        ca: cfg.ca,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: buf,
            text: () => buf.toString('utf8'),
            json: () => JSON.parse(buf.toString('utf8')),
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`timeout ${method} ${url}`)));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** Builder API call with the session cookie; mutating calls send the Origin the app requires. */
export async function api(cfg, session, method, pathname, { json, multipart, expect } = {}) {
  const headers = { cookie: session.cookie, accept: 'application/json' };
  let body;
  if (method !== 'GET') headers.origin = new URL(cfg.appUrl).origin;
  // Mutating routes take JSON only (415 otherwise), even when they read no body.
  if (method !== 'GET' && json === undefined && !multipart) json = {};
  if (json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (multipart) {
    const boundary = `----pfe2e${randomBytes(8).toString('hex')}`;
    headers['content-type'] = `multipart/form-data; boundary=${boundary}`;
    const parts = multipart.map((f) =>
      Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${f.filename}"\r\nContent-Type: ${f.mime}\r\n\r\n`,
        ),
        f.bytes,
        Buffer.from('\r\n'),
      ]),
    );
    body = Buffer.concat([...parts, Buffer.from(`--${boundary}--\r\n`)]);
  }
  const res = await http(cfg, `${cfg.appUrl}${pathname}`, { method, headers, body });
  if (expect !== undefined && res.status !== expect)
    throw new Error(
      `${method} ${pathname}: HTTP ${res.status} (want ${expect}) ${res.text().slice(0, 300)}`,
    );
  return res;
}

/**
 * Follows a run's SSE stream until `done`; returns its events. `onEvent` sees each one as it arrives
 * (the drills kill the worker from there). Reconnects with Last-Event-ID if the stream drops.
 */
export async function followRun(cfg, session, runId, { timeoutMs = 15 * 60_000, onEvent } = {}) {
  const deadline = Date.now() + timeoutMs;
  const events = [];
  let lastId = 0;
  while (Date.now() < deadline) {
    const finished = await new Promise((resolve, reject) => {
      const u = new URL(`${cfg.appUrl}/api/runs/${runId}/events`);
      const req = httpsRequest(
        {
          host: cfg.local ? '127.0.0.1' : u.hostname,
          port: u.port || 443,
          servername: u.hostname,
          path: u.pathname,
          headers: {
            host: u.host,
            cookie: session.cookie,
            accept: 'text/event-stream',
            'last-event-id': String(lastId),
          },
          ca: cfg.ca,
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            return reject(new Error(`run events ${runId}: HTTP ${res.statusCode}`));
          }
          let buf = '';
          let done = false;
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            buf += chunk;
            let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, i);
              buf = buf.slice(i + 2);
              let id;
              let data = '';
              for (const line of block.split('\n')) {
                if (line.startsWith('id:')) id = Number(line.slice(3).trim());
                else if (line.startsWith('data:')) data += line.slice(5).trim();
              }
              if (!data) continue;
              if (id) lastId = id;
              const ev = JSON.parse(data);
              events.push(ev);
              onEvent?.(ev);
              if (ev.type === 'done') {
                done = true;
                req.destroy();
                resolve(true);
              }
            }
          });
          res.on('end', () => resolve(done));
          res.on('error', () => resolve(done));
        },
      );
      req.setTimeout(Math.max(1000, deadline - Date.now()), () => req.destroy());
      req.on('error', (err) => (err.code === 'ECONNRESET' ? resolve(false) : reject(err)));
      req.end();
    });
    if (finished) return events;
    await sleep(1000);
  }
  throw new Error(`run ${runId} did not finish in ${Math.round(timeoutMs / 1000)}s`);
}

export function runStatus(cfg, runId) {
  const [row] = psql(cfg, `select status, coalesce(error, '') from runs where id = ${q(runId)};`);
  return { status: row?.[0], error: row?.[1] };
}

/** Starts a run and follows it; throws unless it ends `succeeded`. */
export async function runToSuccess(cfg, session, projectId, body, log) {
  const res = await api(cfg, session, 'POST', `/api/projects/${projectId}/runs`, {
    json: body,
    expect: 201,
  });
  const { runId } = res.json();
  return finishRun(cfg, session, runId, log);
}
export async function finishRun(cfg, session, runId, log) {
  const events = await followRun(cfg, session, runId, {
    onEvent: (ev) => {
      if (ev.type === 'tool_call') log?.(`tool_call ${ev.name ?? ev.tool ?? ''}`);
      if (ev.type === 'error') log?.(`error: ${ev.message}`);
    },
  });
  const { status, error } = runStatus(cfg, runId);
  if (status !== 'succeeded') throw new Error(`run ${runId} ended ${status}: ${error}`);
  return { runId, events };
}

/** Polls `fn` until it returns a truthy value. */
export async function waitFor(what, fn, { timeoutMs = 120_000, everyMs = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ''}`);
}

/** Exchanges the builder session for a preview cookie on `host` (the /api/preview-auth hop). */
export async function previewCookieFor(cfg, session, authUrl) {
  const hop = await http(cfg, authUrl, { headers: { cookie: session.cookie } });
  if (hop.status !== 302) throw new Error(`preview-auth: HTTP ${hop.status}`);
  const withToken = await http(cfg, hop.headers.location);
  if (withToken.status !== 302) throw new Error(`token hop: HTTP ${withToken.status}`);
  const set = []
    .concat(withToken.headers['set-cookie'] ?? [])
    .find((c) => c.startsWith(`${PREVIEW_COOKIE}=`));
  if (!set) throw new Error('token hop set no preview cookie');
  return set.split(';')[0];
}

// ---------------------------------------------------------------------------------------------
// Workspace hash (a version's manifest vs the files on disk)

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** sha256 over sorted `path\0contentHash\n` lines; equal for a workspace and the manifest it was written from. */
export function treeHash(entries) {
  return sha256(
    Object.entries(entries)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([p, h]) => `${p}\0${h}\n`)
      .join(''),
  );
}
export function workspaceTree(dir) {
  const out = {};
  const walk = (rel) => {
    for (const name of readdirSync(path.join(dir, rel))) {
      const r = rel ? `${rel}/${name}` : name;
      const st = statSync(path.join(dir, r));
      if (st.isDirectory()) walk(r);
      else out[r] = sha256(readFileSync(path.join(dir, r)));
    }
  };
  walk('');
  return out;
}
export function latestManifest(cfg, projectId) {
  const [row] = psql(
    cfg,
    `select number, manifest from versions where project_id = ${q(projectId)} order by number desc limit 1;`,
  );
  return row ? { number: Number(row[0]), manifest: JSON.parse(row[1]) } : null;
}

// ---------------------------------------------------------------------------------------------
// Fixtures, generated so the repo carries no binaries

/** A 96x96 PNG: a solid square in `rgb` with a white inner square (a stand-in logo). */
export function logoPng([r, g, b] = [37, 99, 235]) {
  const size = 96;
  const rows = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 3);
    for (let x = 0; x < size; x++) {
      const inner = x >= 32 && x < 64 && y >= 32 && y < 64;
      row.set(inner ? [255, 255, 255] : [r, g, b], 1 + x * 3);
    }
    rows.push(row);
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A one-page PDF with the given lines of text (Helvetica, standard 14 font). */
export function briefPdf(lines) {
  const esc = (s) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const text = lines
    .map((l, i) => `BT /F1 12 Tf 72 ${740 - i * 18} Td (${esc(l)}) Tj ET`)
    .join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// ---------------------------------------------------------------------------------------------
// Step runner: time and model cost per step, PASS/FAIL/SKIP, stop at the first FAIL or over --max-usd

export class Steps {
  constructor(cfg, { maxUsd = Infinity, spendSql } = {}) {
    this.cfg = cfg;
    this.maxUsd = maxUsd;
    this.spendSql = spendSql; // () => SQL returning the USD spent so far, or null before anything exists
    this.started = Date.now();
    this.rows = [];
  }
  spend() {
    const sql = this.spendSql?.();
    return sql ? Number(psqlValue(this.cfg, sql) ?? 0) : 0;
  }
  async step(name, fn) {
    const before = this.spend();
    if (before >= this.maxUsd)
      this.fail(
        name,
        new Error(`--max-usd ${this.maxUsd} reached before the step ($${before.toFixed(4)})`),
        0,
        0,
      );
    const t0 = Date.now();
    const notes = [];
    try {
      const result = await fn((msg) => notes.push(msg));
      const cost = this.spend() - before;
      this.print('PASS', name, Date.now() - t0, cost, notes);
      const total = this.spend();
      if (total > this.maxUsd)
        this.fail(
          'budget',
          new Error(`total model cost $${total.toFixed(4)} is over --max-usd ${this.maxUsd}`),
          0,
          0,
        );
      return result;
    } catch (err) {
      this.fail(name, err, Date.now() - t0, this.spend() - before, notes);
    }
  }
  skip(name, reason) {
    this.print('SKIP', name, 0, 0, [reason]);
  }
  print(verdict, name, ms, cost, notes = []) {
    this.rows.push({ verdict, name, ms, cost });
    const line = `${verdict.padEnd(4)}  ${name.padEnd(34)} ${(ms / 1000).toFixed(1).padStart(7)}s  $${cost.toFixed(4)}`;
    console.log(line);
    for (const n of notes) console.log(`        ${n}`);
  }
  fail(name, err, ms, cost, notes = []) {
    this.print('FAIL', name, ms, cost, [...notes, err.message]);
    this.summary(false);
    process.exit(1);
  }
  summary(ok) {
    const total = this.spend();
    console.log(
      `\n${ok ? 'PASS' : 'FAIL'}  total ${((Date.now() - this.started) / 1000).toFixed(1)}s, model cost $${total.toFixed(4)}` +
        (Number.isFinite(this.maxUsd) ? ` (cap $${this.maxUsd})` : ''),
    );
  }
}

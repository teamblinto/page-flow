#!/usr/bin/env node
// MVP gate, golden path (IMPLEMENTATION_PLAN P12.1-P12.3). Node built-ins only.
//
//   node infra/e2e/golden-path.mjs --env-file .env --max-usd 3
//   node infra/e2e/golden-path.mjs --local --env-file .env.e2e --max-usd 3 \
//     --compose "docker compose -p page-flow-e2e --env-file .env.e2e -f compose.yaml -f infra/e2e/compose.e2e.yaml"
//
// Uses the models the registry maps (real calls, real cost), stops at the first FAIL or once the
// model cost passes --max-usd, and exits non-zero on FAIL. See README "Running the MVP gate".
import { createHash, randomBytes } from 'node:crypto';
import {
  PREVIEW_COOKIE,
  Steps,
  api,
  briefPdf,
  compose,
  finishRun,
  http,
  latestManifest,
  loadConfig,
  logoPng,
  mintSession,
  previewCookieFor,
  psql,
  psqlValue,
  q,
  runToSuccess,
  treeHash,
  waitFor,
  workspaceEmail,
  workspaceTree,
} from './lib.mjs';

const USAGE = `Usage: node infra/e2e/golden-path.mjs --max-usd <n> [--env-file .env] [--compose "docker compose ..."] [--local]`;

const cfg = loadConfig({ 'max-usd': { type: 'string' } });
if (cfg.flags.help || !cfg.flags['max-usd']) {
  console.log(USAGE);
  process.exit(cfg.flags.help ? 0 : 2);
}
const maxUsd = Number(cfg.flags['max-usd']);
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const startedAt = Math.floor(Date.now() / 1000);

let session;
let projectId;
let slug;
const steps = new Steps(cfg, {
  maxUsd,
  spendSql: () =>
    session &&
    `select coalesce(sum(c.cost_usd), 0) from llm_calls c join runs r on r.id = c.run_id
     where r.created_by = ${q(session.userId)} and c.created_at >= to_timestamp(${startedAt});`,
});
const host = (kind) => `${slug}.${kind}.${cfg.rootDomain}`;
const hasVersion = (n) =>
  psqlValue(
    cfg,
    `select count(*) from versions where project_id = ${q(projectId)} and number = ${n};`,
  ) === '1';

console.log(`golden path against ${cfg.appUrl} (cap $${maxUsd})\n`);

await steps.step('preflight', async (note) => {
  const health = await http(cfg, `${cfg.appUrl}/api/health`);
  if (health.status !== 200) throw new Error(`/api/health: HTTP ${health.status}`);
  const roles = psql(
    cfg,
    `select r.role, m.provider, m.model_id from model_roles r join ai_models m on m.id = r.ai_model_id order by r.role;`,
  );
  if (roles.length === 0)
    throw new Error(
      'no model roles mapped; seed the registry with the admin CLI (README "Running the MVP gate")',
    );
  note(`roles: ${roles.map(([r, p, m]) => `${r}=${p}/${m}`).join(', ')}`);
  session = mintSession(cfg, { email: workspaceEmail(cfg), name: 'MVP gate' });
  await api(cfg, session, 'GET', '/api/projects', { expect: 200 });
  note(`signed in as the seeded Workspace user ${session.email}`);
});

await steps.step('create project', async (note) => {
  slug = `gate-${randomBytes(3).toString('hex')}`;
  const res = await api(cfg, session, 'POST', '/api/projects', {
    json: { name: `MVP gate ${slug}`, slug },
    expect: 201,
  });
  projectId = res.json().id;
  note(`${slug} (${projectId})`);
});

const logo = logoPng();
let logoAsset;
let assetIds;
await steps.step('upload brief PDF and logo', async (note) => {
  const pdf = briefPdf([
    'Harbor Lane Physio - landing page brief',
    'Audience: office workers in Leeds with back and neck pain.',
    'Offer: a free 20-minute posture assessment, booked online.',
    'Sections: hero with the offer, three services (sports injury, back pain, posture),',
    'two short testimonials, pricing from GBP 45 a session, a booking call to action.',
    'Tone: warm, plain English, no medical jargon. Brand colour: #2563eb.',
  ]);
  const res = await api(cfg, session, 'POST', `/api/projects/${projectId}/assets`, {
    multipart: [
      { filename: 'brief.pdf', mime: 'application/pdf', bytes: pdf },
      { filename: 'logo.png', mime: 'image/png', bytes: logo },
    ],
    expect: 201,
  });
  assetIds = res.json().assets.map((a) => a.id);
  await waitFor('assets ready', () => {
    const rows = psql(cfg, `select status from assets where id in (${assetIds.map(q).join(',')});`);
    if (rows.some(([s]) => s === 'failed')) throw new Error('an asset failed processing');
    return rows.length === 2 && rows.every(([s]) => s === 'ready');
  });
  const [id, hash] = psql(
    cfg,
    `select id, processed_hash from assets where project_id = ${q(projectId)} and mime = 'image/png';`,
  )[0];
  logoAsset = { id, hash };
  note(`logo processed as /assets/${hash}.png`);
});

await steps.step('intake', async (note) => {
  await runToSuccess(
    cfg,
    session,
    projectId,
    { kind: 'intake', assetIds, text: 'Use the attached brief. The PNG is our logo.' },
    note,
  );
});

let specId;
await steps.step('plan', async (note) => {
  await runToSuccess(cfg, session, projectId, { kind: 'plan' }, note);
  specId = psqlValue(
    cfg,
    `select id from page_specs where project_id = ${q(projectId)} and status = 'proposed' order by created_at desc limit 1;`,
  );
  if (!specId) throw new Error('plan run left no proposed page spec');
});

await steps.step('approve and generate (v1)', async (note) => {
  const res = await api(cfg, session, 'POST', `/api/projects/${projectId}/plan/${specId}/approve`, {
    expect: 201,
  });
  await finishRun(cfg, session, res.json().runId, note);
  if (!hasVersion(1)) throw new Error('no version 1');
});

let devCookie;
await steps.step('dev preview 200', async (note) => {
  const res = await api(cfg, session, 'POST', `/api/projects/${projectId}/sandbox/session`, {
    json: {},
    expect: 200,
  });
  const { mode, authUrl } = res.json();
  if (mode !== 'dev')
    throw new Error(`sandbox session answered mode=${mode}; a dev slot should be free`);
  devCookie = await previewCookieFor(cfg, session, authUrl);
  const page = await waitFor(
    'dev server',
    async () => {
      const r = await http(cfg, `https://${host('dev')}/`, { headers: { cookie: devCookie } });
      return r.status === 200 ? r : null;
    },
    { timeoutMs: 180_000, everyMs: 2000 },
  );
  if (!/<div id="root">/.test(page.text())) throw new Error('dev page has no #root');
  note(`https://${host('dev')}/ 200`);
});

await steps.step('chat edit with the logo (v2)', async (note) => {
  const { events } = await runToSuccess(
    cfg,
    session,
    projectId,
    {
      kind: 'edit',
      message:
        'Put our uploaded logo (the PNG from list_assets) in the top-left of the page header, ' +
        'about 48px tall, with alt text "Harbor Lane Physio".',
    },
    note,
  );
  if (!events.some((e) => e.type === 'tool_call' && e.name === 'list_assets'))
    note('note: the agent did not call list_assets');
  if (!hasVersion(2)) throw new Error('no version 2');
  const v2 = latestManifest(cfg, projectId);
  const assetPath = `public/assets/${logoAsset.hash}.png`;
  if (v2.manifest[assetPath] !== logoAsset.hash)
    throw new Error(`v2 manifest lacks ${assetPath} (D24)`);
  note(`v2 manifest carries ${assetPath}`);
});

await steps.step('logo renders: dev preview', async (note) => {
  const r = await waitFor(
    'logo on the dev server',
    async () => {
      const x = await http(cfg, `https://${host('dev')}/assets/${logoAsset.hash}.png`, {
        headers: { cookie: devCookie },
      });
      return x.status === 200 ? x : null;
    },
    { timeoutMs: 60_000, everyMs: 2000 },
  );
  if (sha256(r.body) !== logoAsset.hash) throw new Error('dev preview served different bytes');
  note(`${r.headers['content-type']}, ${r.body.length} bytes, hash matches`);
});

await steps.step('logo renders: built preview', async (note) => {
  const auth = new URL('/api/preview-auth', cfg.appUrl);
  auth.searchParams.set('host', host('preview'));
  auth.searchParams.set('path', '/');
  const cookie = await previewCookieFor(cfg, session, auth.toString());
  const r = await waitFor(
    'built preview of v2',
    async () => {
      const x = await http(cfg, `https://${host('preview')}/assets/${logoAsset.hash}.png`, {
        headers: { cookie },
      });
      return x.status === 200 ? x : null;
    },
    { timeoutMs: 300_000, everyMs: 3000 },
  );
  if (sha256(r.body) !== logoAsset.hash) throw new Error('built preview served different bytes');
  const index = await http(cfg, `https://${host('preview')}/`, { headers: { cookie } });
  const script = /<script[^>]+src="([^"]+\.js)"/.exec(index.text())?.[1];
  const bundle = script
    ? (await http(cfg, `https://${host('preview')}${script}`, { headers: { cookie } })).text()
    : '';
  if (!bundle.includes(`/assets/${logoAsset.hash}.png`))
    throw new Error('built bundle does not reference the logo');
  note(`served with the right hash and referenced from ${script}`);
});

await steps.step('restore v1 (v3)', async (note) => {
  await api(cfg, session, 'POST', `/api/projects/${projectId}/versions/1/restore`, {
    json: {},
    expect: 201,
  });
  if (!hasVersion(3)) throw new Error('no version 3');
  const [v1, v3] = [1, 3].map((n) =>
    JSON.parse(
      psqlValue(
        cfg,
        `select manifest from versions where project_id = ${q(projectId)} and number = ${n};`,
      ),
    ),
  );
  if (treeHash(v1) !== treeHash(v3)) throw new Error('v3 manifest differs from v1');
  try {
    const disk = await waitFor(
      'workspace at v3',
      () => treeHash(workspaceTree(`${cfg.workspacesHostDir}/${slug}`)) === treeHash(v3),
      {
        timeoutMs: 30_000,
      },
    );
    if (disk) note('workspace on disk equals v1');
  } catch (err) {
    if (err.message.includes('EACCES'))
      note('workspace not readable by this user; manifest check only');
    else throw err;
  }
});

const github = JSON.parse(
  compose(cfg, [
    'exec',
    '-T',
    'worker',
    'node',
    '--input-type=module',
    '-e',
    githubProbe(projectId),
  ])
    .trim()
    .split('\n')
    .pop(),
);
if (!github.configured)
  steps.skip('GitHub: 3 Builder-Version commits', 'GitHub App not configured');
else
  await steps.step('GitHub: 3 Builder-Version commits', async (note) => {
    const ok = await waitFor(
      'github sync of v3',
      () => {
        const g = JSON.parse(
          compose(cfg, [
            'exec',
            '-T',
            'worker',
            'node',
            '--input-type=module',
            '-e',
            githubProbe(projectId),
          ])
            .trim()
            .split('\n')
            .pop(),
        );
        const trailers = (g.messages ?? [])
          .map((m) => /\n\nBuilder-Version: (\d+)$/.exec(m)?.[1])
          .filter(Boolean);
        return ['1', '2', '3'].every((n) => trailers.includes(n)) ? g : null;
      },
      { timeoutMs: 300_000, everyMs: 5000 },
    );
    note(`${ok.repo}: commits with Builder-Version 1, 2, 3`);
  });

await steps.step('share link: 302 then 200, noindex', async (note) => {
  const res = await api(cfg, session, 'POST', `/api/projects/${projectId}/share-links`, {
    json: { label: 'MVP gate' },
    expect: 201,
  });
  const link = res.json();
  const first = await http(cfg, link.url); // no builder cookie, no preview cookie
  if (first.status !== 302) throw new Error(`share link: HTTP ${first.status}, want 302`);
  const cookie = []
    .concat(first.headers['set-cookie'] ?? [])
    .find((c) => c.startsWith(`${PREVIEW_COOKIE}=`))
    ?.split(';')[0];
  if (!cookie) throw new Error('share link set no cookie');
  const page = await http(cfg, new URL(first.headers.location, link.url).toString(), {
    headers: { cookie },
  });
  if (page.status !== 200) throw new Error(`after redirect: HTTP ${page.status}`);
  if (!/noindex/.test(page.headers['x-robots-tag'] ?? ''))
    throw new Error('no X-Robots-Tag noindex');
  note(`302 -> 200, X-Robots-Tag: ${page.headers['x-robots-tag']}`);

  await api(cfg, session, 'DELETE', `/api/projects/${projectId}/share-links`, {
    json: { id: link.id },
    expect: 204,
  });
  const after = await http(cfg, `https://${host('preview')}/`, { headers: { cookie } });
  if (after.status !== 302 || !after.headers.location?.includes('/api/preview-auth'))
    throw new Error(`revoked link's cookie: HTTP ${after.status}, want 302 to preview-auth`);
  note('after revoke the same cookie is sent to sign-in (302 /api/preview-auth)');
});

steps.summary(true);
console.log(`project ${slug} (${projectId})`);

/** Lists the project's repo commits with the worker's own GitHub App client; prints one JSON line. */
function githubProbe(id) {
  return `
const { githubFromEnv } = await import('/app/dist/github/client.js');
const { createDb } = await import('@page-flow/db');
const g = githubFromEnv(process.env);
if (!g) { console.log(JSON.stringify({ configured: false })); process.exit(0); }
const { pool } = createDb(process.env.DATABASE_URL);
const { rows } = await pool.query('select owner, name from github_repos where project_id = $1', [${JSON.stringify(id)}]);
if (!rows[0]) { console.log(JSON.stringify({ configured: true, messages: [] })); process.exit(0); }
const repo = rows[0].owner + '/' + rows[0].name;
const commits = await g.request('GET', '/repos/' + repo + '/commits?per_page=20');
console.log(JSON.stringify({ configured: true, repo, messages: commits.map((c) => c.commit.message) }));
process.exit(0);
`;
}

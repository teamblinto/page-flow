#!/usr/bin/env node
// MVP gate, failure drills (IMPLEMENTATION_PLAN P12). Node built-ins only. One flag per drill:
//
//   --worker-kill    SIGKILL the worker mid-edit: the run ends `failed`, the workspace equals the last version
//   --github-egress  GitHub unreachable from the worker: edits and previews still work, sync catches up after
//   --budget         llm_calls seeded over DAILY_BUDGET_USD: the run is refused before any model call
//   --slots          MAX_DEV_CONTAINERS dev servers running: the next session gets the built preview, nothing evicted
//
//   node infra/e2e/drills.mjs --all --max-usd 2 [--env-file .env] [--compose "docker compose ..."] [--local]
//
// Projects are made by cloning the newest approved brief and page spec (a golden-path run leaves one) and
// approving it, which generates v1 without a model call. With no spec to clone, one project is planned
// for real first. --docker sets the docker CLI used to list dev containers (default "docker").
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {
  Steps,
  api,
  compose,
  finishRun,
  followRun,
  http,
  latestManifest,
  loadConfig,
  mintSession,
  previewCookieFor,
  psql,
  psqlValue,
  q,
  runStatus,
  runToSuccess,
  treeHash,
  waitFor,
  workspaceEmail,
  workspaceTree,
} from './lib.mjs';

const DRILLS = ['worker-kill', 'github-egress', 'budget', 'slots'];
const cfg = loadConfig({
  ...Object.fromEntries(DRILLS.map((d) => [d, { type: 'boolean', default: false }])),
  all: { type: 'boolean', default: false },
  'max-usd': { type: 'string', default: '2' },
  docker: { type: 'string', default: process.env.PF_DOCKER ?? 'docker' },
});
const selected = DRILLS.filter((d) => cfg.flags.all || cfg.flags[d]);
if (cfg.flags.help || selected.length === 0) {
  console.log(
    `Usage: node infra/e2e/drills.mjs [--all | ${DRILLS.map((d) => `--${d}`).join(' ')}] [--max-usd 2] [--env-file .env] [--compose "..."] [--local] [--docker docker]`,
  );
  process.exit(cfg.flags.help ? 0 : 2);
}
const startedAt = Math.floor(Date.now() / 1000);
let session;
const steps = new Steps(cfg, {
  maxUsd: Number(cfg.flags['max-usd']),
  spendSql: () =>
    session &&
    `select coalesce(sum(c.cost_usd), 0) from llm_calls c join runs r on r.id = c.run_id
     where r.created_by = ${q(session.userId)} and c.created_at >= to_timestamp(${startedAt});`,
});

function docker(args) {
  const [cmd, ...pre] = cfg.flags.docker.split(/\s+/);
  const r = spawnSync(cmd, [...pre, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`docker ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout;
}
/** name -> container id of every running dev server (pf-dev-<slug>, the dev containers' fixed name prefix). */
function runningDevContainers() {
  const out = docker(['ps', '--filter', 'name=^pf-dev-', '--format', '{{.Names}} {{.ID}}']);
  return Object.fromEntries(
    out
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split(' ')),
  );
}

/** A project with v1. Clones the newest approved brief + spec when one exists (no model call), else plans one. */
async function makeProject(note, label) {
  const slug = `drill-${label}-${randomBytes(2).toString('hex')}`;
  const res = await api(cfg, session, 'POST', '/api/projects', {
    json: { name: `Drill ${slug}`, slug },
    expect: 201,
  });
  const projectId = res.json().id;
  const source = psql(
    cfg,
    `select b.content, s.plan from page_specs s join briefs b on b.id = s.brief_id
     where s.status = 'approved' order by s.approved_at desc limit 1;`,
  )[0];
  let specId;
  if (source) {
    specId = psqlValue(
      cfg,
      `with b as (insert into briefs (project_id, revision, content, created_by)
                  values (${q(projectId)}, 1, ${q(source[0])}::jsonb, ${q(session.userId)}) returning id)
       insert into page_specs (project_id, brief_id, plan) select ${q(projectId)}, b.id, ${q(source[1])}::jsonb from b returning id;`,
    );
    note(`${slug}: cloned an approved brief and spec`);
  } else {
    await runToSuccess(cfg, session, projectId, { kind: 'intake', text: DRILL_BRIEF }, note);
    await runToSuccess(cfg, session, projectId, { kind: 'plan' }, note);
    specId = psqlValue(
      cfg,
      `select id from page_specs where project_id = ${q(projectId)} and status = 'proposed' order by created_at desc limit 1;`,
    );
    note(`${slug}: planned from a text brief`);
  }
  const approve = await api(
    cfg,
    session,
    'POST',
    `/api/projects/${projectId}/plan/${specId}/approve`,
    { expect: 201 },
  );
  await finishRun(cfg, session, approve.json().runId);
  return { projectId, slug };
}
const DRILL_BRIEF =
  'Landing page for Copper Kettle Bakery in York: sourdough and pastries, order online for pickup, ' +
  'opening hours, three customer quotes, a call to action to order. Warm, short copy.';

async function devSession(project) {
  const res = await api(
    cfg,
    session,
    'POST',
    `/api/projects/${project.projectId}/sandbox/session`,
    { json: {}, expect: 200 },
  );
  return res.json();
}
async function devPage200(project, authUrl) {
  const cookie = await previewCookieFor(cfg, session, authUrl);
  await waitFor(
    `${project.slug} dev server`,
    async () =>
      (await http(cfg, `https://${project.slug}.dev.${cfg.rootDomain}/`, { headers: { cookie } }))
        .status === 200,
    { timeoutMs: 180_000, everyMs: 2000 },
  );
}
async function builtCookie(project) {
  const auth = new URL('/api/preview-auth', cfg.appUrl);
  auth.searchParams.set('host', `${project.slug}.preview.${cfg.rootDomain}`);
  auth.searchParams.set('path', '/');
  return previewCookieFor(cfg, session, auth.toString());
}
/** Waits until the built preview's JS bundle contains `text`. */
async function builtPreviewShows(project, text) {
  const cookie = await builtCookie(project);
  const base = `https://${project.slug}.preview.${cfg.rootDomain}`;
  await waitFor(
    'built preview with the edit',
    async () => {
      const index = await http(cfg, `${base}/`, { headers: { cookie } });
      const script = /<script[^>]+src="([^"]+\.js)"/.exec(index.text())?.[1];
      return (
        script &&
        (await http(cfg, `${base}${script}`, { headers: { cookie } })).text().includes(text)
      );
    },
    { timeoutMs: 300_000, everyMs: 3000 },
  );
}
const workerHasGithub = () =>
  compose(cfg, [
    'exec',
    '-T',
    'worker',
    'node',
    '-e',
    'process.stdout.write(process.env.GITHUB_APP_ID ? "yes" : "no")',
  ]).trim() === 'yes';

console.log(`drills ${selected.join(', ')} against ${cfg.appUrl}\n`);

await steps.step('preflight', async (note) => {
  if ((await http(cfg, `${cfg.appUrl}/api/health`)).status !== 200)
    throw new Error('/api/health is not 200');
  session = mintSession(cfg, { email: workspaceEmail(cfg), name: 'MVP gate' });
  await api(cfg, session, 'GET', '/api/projects', { expect: 200 });
  note(`signed in as ${session.email}`);
});

if (selected.includes('worker-kill')) {
  let project;
  await steps.step('worker-kill: setup', async (note) => {
    project = await makeProject(note, 'kill');
  });
  await steps.step('worker-kill: SIGKILL mid-edit', async (note) => {
    const before = latestManifest(cfg, project.projectId);
    const res = await api(cfg, session, 'POST', `/api/projects/${project.projectId}/runs`, {
      json: { kind: 'edit', message: 'Rewrite every section heading to be shorter and punchier.' },
      expect: 201,
    });
    const { runId } = res.json();
    // Kill once the agent is working (first tool call), so the run is `running` and may have touched files.
    await waitFor(
      'the edit to make a tool call',
      () =>
        psqlValue(
          cfg,
          `select count(*) from run_events where run_id = ${q(runId)} and payload->>'type' = 'tool_call';`,
        ) !== '0',
      { timeoutMs: 180_000, everyMs: 500 },
    );
    compose(cfg, ['kill', '-s', 'SIGKILL', 'worker']);
    note('worker killed after the first tool call');
    compose(cfg, ['start', 'worker']);
    const events = await followRun(cfg, session, runId, { timeoutMs: 180_000 });
    const { status, error } = runStatus(cfg, runId);
    if (status !== 'failed') throw new Error(`run ended ${status}, want failed`);
    if (!events.some((e) => e.type === 'error')) throw new Error('no error event on the stream');
    note(`run failed: ${error}`);
    const after = latestManifest(cfg, project.projectId);
    if (after.number !== before.number) throw new Error(`a version was made (v${after.number})`);
    const want = treeHash(before.manifest);
    await waitFor(
      'workspace reset to the last version',
      () => treeHash(workspaceTree(path.join(cfg.workspacesHostDir, project.slug))) === want,
      {
        timeoutMs: 60_000,
      },
    );
    note(`workspace hash equals v${before.number} (${want.slice(0, 12)})`);
  });
}

if (selected.includes('github-egress')) {
  const override = path.join(os.tmpdir(), `pf-no-github-${process.pid}.yaml`);
  // Every GitHub host resolves to loopback inside the worker: connections are refused at once.
  writeFileSync(
    override,
    `services:\n  worker:\n    extra_hosts:\n${[
      'github.com',
      'api.github.com',
      'uploads.github.com',
      'codeload.github.com',
    ]
      .map((h) => `      - '${h}:127.0.0.1'`)
      .join('\n')}\n`,
  );
  let project;
  let marker;
  let version;
  await steps.step('github-egress: setup', async (note) => {
    project = await makeProject(note, 'egress');
  });
  await steps.step('github-egress: blocked, edits still work', async (note) => {
    compose(cfg, ['-f', override, 'up', '-d', 'worker']);
    const probe = compose(
      cfg,
      [
        'exec',
        '-T',
        'worker',
        'node',
        '-e',
        "fetch('https://api.github.com').then(()=>process.exit(0),()=>process.exit(1))",
      ],
      { allowFail: true },
    );
    if (probe.status === 0) throw new Error('api.github.com still reachable from the worker');
    note('api.github.com unreachable from the worker');
    marker = `Drill ${randomBytes(3).toString('hex')}`;
    await runToSuccess(
      cfg,
      session,
      project.projectId,
      { kind: 'edit', message: `Change the main hero headline to exactly: ${marker}` },
      note,
    );
    version = latestManifest(cfg, project.projectId).number;
    const s = await devSession(project);
    if (s.mode === 'dev') {
      await devPage200(project, s.authUrl);
      note('dev preview 200');
    } else note('dev slots full; dev preview not checked (see --slots)');
    await builtPreviewShows(project, marker);
    note(`built preview of v${version} shows "${marker}"`);
    if (workerHasGithub()) {
      const sha = psqlValue(
        cfg,
        `select coalesce(commit_sha, '') from versions where project_id = ${q(project.projectId)} and number = ${version};`,
      );
      if (sha) throw new Error('v' + version + ' got a commit while GitHub was blocked');
      note(`v${version} not yet on GitHub`);
    }
  });
  await steps.step('github-egress: restored, sync catches up', async (note) => {
    compose(cfg, ['up', '-d', 'worker']);
    if (!workerHasGithub()) {
      note('GitHub App not configured: catch-up not checkable here');
      return;
    }
    const sha = await waitFor(
      'github sync to catch up',
      () =>
        psqlValue(
          cfg,
          `select commit_sha from versions where project_id = ${q(project.projectId)} and number = ${version} and commit_sha is not null;`,
        ),
      { timeoutMs: 600_000, everyMs: 5000 },
    );
    note(`v${version} pushed as ${sha.slice(0, 12)}`);
  });
}

if (selected.includes('budget')) {
  let project;
  let drillUser;
  let seedRunId;
  await steps.step('budget: setup', async (note) => {
    project = await makeProject(note, 'budget');
    drillUser = mintSession(cfg, {
      email: workspaceEmail(cfg, 'e2e-budget'),
      name: 'MVP gate budget drill',
    });
    psql(
      cfg,
      `insert into project_members (project_id, user_id, role) values (${q(project.projectId)}, ${q(drillUser.userId)}, 'member') on conflict do nothing;`,
    );
    // A finished run of the drill user carrying $10.50 of today's spend (DAILY_BUDGET_USD is 10).
    seedRunId = psqlValue(
      cfg,
      `insert into runs (project_id, kind, status, created_by, finished_at) values (${q(project.projectId)}, 'edit', 'failed', ${q(drillUser.userId)}, now()) returning id;`,
    );
    psql(
      cfg,
      `insert into llm_calls (run_id, provider, model, cost_usd, latency_ms) values (${q(seedRunId)}, 'drill', 'seed', 10.5, 0);`,
    );
    note(`seeded $10.50 of spend today for ${drillUser.email}`);
  });
  await steps.step('budget: run refused before a model call', async (note) => {
    try {
      const res = await api(cfg, drillUser, 'POST', `/api/projects/${project.projectId}/runs`, {
        json: { kind: 'edit', message: 'Make the footer text smaller.' },
        expect: 201,
      });
      const { runId } = res.json();
      const events = await followRun(cfg, drillUser, runId, { timeoutMs: 120_000 });
      const err = events.find((e) => e.type === 'error')?.message ?? '';
      if (!/Daily AI budget used up/.test(err)) throw new Error(`stream error was "${err}"`);
      if (runStatus(cfg, runId).status !== 'failed') throw new Error('run did not fail');
      const calls = psqlValue(cfg, `select count(*) from llm_calls where run_id = ${q(runId)};`);
      if (calls !== '0') throw new Error(`${calls} model calls were made`);
      note(`stream: "${err}"`);
      note('0 model calls for the run');
    } finally {
      psql(
        cfg,
        `delete from runs where id = ${q(seedRunId)}; delete from project_members where project_id = ${q(project.projectId)} and user_id = ${q(drillUser.userId)};`,
      );
    }
  });
}

if (selected.includes('slots')) {
  const max = cfg.maxDevContainers;
  await steps.step(`slots: fill ${max} dev slots`, async (note) => {
    const initial = runningDevContainers();
    if (Object.keys(initial).length > max)
      throw new Error(`${Object.keys(initial).length} dev containers already run (cap ${max})`);
    note(`${Object.keys(initial).length} dev container(s) already running`);
    while (Object.keys(runningDevContainers()).length < max) {
      const p = await makeProject(note, 'slot');
      const s = await devSession(p);
      if (s.mode !== 'dev')
        throw new Error(
          `${p.slug}: mode ${s.mode} with ${Object.keys(runningDevContainers()).length}/${max} running`,
        );
      await devPage200(p, s.authUrl);
      note(`${p.slug}: dev server up`);
    }
  });
  await steps.step('slots: next session gets the built preview', async (note) => {
    const before = runningDevContainers();
    const p = await makeProject(note, 'slot');
    const s = await devSession(p);
    if (s.mode !== 'built') throw new Error(`mode ${s.mode}, want built`);
    if (new URL(s.iframeUrl).host !== `${p.slug}.preview.${cfg.rootDomain}`)
      throw new Error(`iframeUrl ${s.iframeUrl}`);
    const cookie = await builtCookie(p);
    // The first build is published by preview-build shortly after generate; wait for it.
    await waitFor(
      'built preview 200',
      async () =>
        (await http(cfg, `https://${p.slug}.preview.${cfg.rootDomain}/`, { headers: { cookie } }))
          .status === 200,
      { timeoutMs: 300_000, everyMs: 2000 },
    );
    note(`mode=built, ${s.iframeUrl} 200`);
    const after = runningDevContainers();
    const same =
      Object.keys(before).length === Object.keys(after).length &&
      Object.entries(before).every(([n, id]) => after[n] === id);
    if (!same)
      throw new Error(
        `dev containers changed: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`,
      );
    if (Object.keys(runningDevContainers()).includes(`pf-dev-${p.slug}`))
      throw new Error('a dev container started over the cap');
    note(`still running, none removed: ${Object.keys(after).join(', ')}`);
    // P12.2: the third user can still queue an edit; it lands in the built preview.
    const marker = `Slot ${randomBytes(3).toString('hex')}`;
    await runToSuccess(
      cfg,
      session,
      p.projectId,
      { kind: 'edit', message: `Change the main hero headline to exactly: ${marker}` },
      note,
    );
    await builtPreviewShows(p, marker);
    note(`edit queued and ran on the built-preview project; built preview shows "${marker}"`);
  });
}

steps.summary(true);

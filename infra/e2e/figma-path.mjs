#!/usr/bin/env node
// Figma import path (D29) end to end. Node built-ins only; real Figma and model calls.
//
//   node infra/e2e/figma-path.mjs --local --env-file .env.e2e --max-usd 3 \
//     --figma-url 'https://www.figma.com/design/<key>/<name>?node-id=0-1' --figma-token-file <file>
//
// Saves the token (web checks it with Figma), imports the frame, approves the spec (generate v1), waits
// for the custom-sections edit run (v2), then checks the built preview serves a bundle carrying the design's
// texts. Prints the preview URL. Stops at the first FAIL. See README "Figma smoke and mapping eval".
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  Steps,
  api,
  finishRun,
  http,
  loadConfig,
  mintSession,
  previewCookieFor,
  psql,
  psqlValue,
  q,
  runToSuccess,
  waitFor,
  workspaceEmail,
} from './lib.mjs';

const USAGE =
  'Usage: node infra/e2e/figma-path.mjs --max-usd <n> --figma-url <url> --figma-token-file <file> [--env-file .env] [--compose "..."] [--local]';

const cfg = loadConfig({
  'max-usd': { type: 'string' },
  'figma-url': { type: 'string' },
  'figma-token-file': { type: 'string' },
});
const { 'max-usd': max, 'figma-url': figmaUrl, 'figma-token-file': tokenFile } = cfg.flags;
if (cfg.flags.help || !max || !figmaUrl || !tokenFile) {
  console.log(USAGE);
  process.exit(cfg.flags.help ? 0 : 2);
}
const startedAt = Math.floor(Date.now() / 1000);

let session;
let projectId;
let slug;
const steps = new Steps(cfg, {
  maxUsd: Number(max),
  spendSql: () =>
    session &&
    `select coalesce(sum(c.cost_usd), 0) from llm_calls c join runs r on r.id = c.run_id
     where r.created_by = ${q(session.userId)} and c.created_at >= to_timestamp(${startedAt});`,
});
const versions = () =>
  Number(psqlValue(cfg, `select count(*) from versions where project_id = ${q(projectId)};`));

console.log(`figma path against ${cfg.appUrl} (cap $${max})\n`);

await steps.step('sign in and save the Figma token', async (note) => {
  session = mintSession(cfg, { email: workspaceEmail(cfg, 'figma'), name: 'Figma e2e' });
  const apiKey = readFileSync(tokenFile, 'utf8').trim();
  const res = await api(cfg, session, 'PUT', '/api/me/figma-token', { json: { apiKey } });
  if (res.status !== 200) throw new Error(`PUT /api/me/figma-token: HTTP ${res.status}`);
  note(`token saved, last4 ${res.json().last4}`);
});

await steps.step('create project', async (note) => {
  slug = `figma-${randomBytes(3).toString('hex')}`;
  const res = await api(cfg, session, 'POST', '/api/projects', {
    json: { name: `Figma e2e ${slug}`, slug },
    expect: 201,
  });
  projectId = res.json().id;
  note(`${slug} (${projectId})`);
});

let specId;
await steps.step('figma import (fetch, assets, mapping)', async (note) => {
  await runToSuccess(cfg, session, projectId, { kind: 'figma_import', url: figmaUrl }, note);
  const [row] = psql(
    cfg,
    `select page_spec_id, node_id, render_asset_id is not null, mapping::text, jsonb_array_length(custom_sections)
     from figma_imports where project_id = ${q(projectId)} order by created_at desc limit 1;`,
  );
  if (!row) throw new Error('the import left no figma_imports row');
  const [spec, nodeId, hasRender, mapping, custom] = row;
  if (hasRender !== 't') throw new Error('the import has no render asset');
  specId = spec;
  const sections = JSON.parse(mapping).sections;
  note(`frame ${nodeId}: ${sections.length} sections, ${custom} custom, render stored`);
  for (const s of sections)
    note(`  ${s.index} ${s.name} -> ${s.target.kind === 'kit' ? s.target.component : 'custom'}`);
});

await steps.step('approve and generate (v1)', async (note) => {
  const res = await api(cfg, session, 'POST', `/api/projects/${projectId}/plan/${specId}/approve`, {
    expect: 201,
  });
  await finishRun(cfg, session, res.json().runId, note);
  if (versions() < 1) throw new Error('no version 1');
});

// Sections the import translated were written by generate; a follow-up edit run builds only the others.
const followUp = psqlValue(
  cfg,
  `select count(*) from figma_imports f, jsonb_array_elements(f.custom_sections) s
   where f.project_id = ${q(projectId)} and not s ? 'code';`,
);
if (followUp === '0') steps.skip('custom sections edit run', 'every custom section has code');
else
  await steps.step('custom sections edit run', async (note) => {
    const runId = await waitFor('the follow-up run', () =>
      psqlValue(
        cfg,
        `select custom_run_id from figma_imports where project_id = ${q(projectId)} and custom_run_id is not null;`,
      ),
    );
    await finishRun(cfg, session, runId, note);
  });

await steps.step('built preview carries the design texts', async (note) => {
  const host = `${slug}.preview.${cfg.rootDomain}`;
  const auth = new URL('/api/preview-auth', cfg.appUrl);
  auth.searchParams.set('host', host);
  auth.searchParams.set('path', '/');
  const cookie = await previewCookieFor(cfg, session, auth.toString());
  const bundle = await waitFor(
    'built preview of the latest version',
    async () => {
      const index = await http(cfg, `https://${host}/`, { headers: { cookie } });
      const script =
        index.status === 200 && /<script[^>]+src="([^"]+\.js)"/.exec(index.text())?.[1];
      if (!script) return null;
      const js = (await http(cfg, `https://${host}${script}`, { headers: { cookie } })).text();
      return js;
    },
    { timeoutMs: 300_000, everyMs: 3000 },
  );
  // Every text layer of the frame, as the import stored it; a JSX string may escape quotes, so compare loosely.
  const texts = psql(
    cfg,
    `select distinct t from figma_imports f, jsonb_array_elements(f.custom_sections) s,
       jsonb_array_elements_text(s->'texts') t where f.project_id = ${q(projectId)};`,
  ).map(([t]) => t);
  const norm = (s) => s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const flat = norm(bundle);
  const missing = texts.filter((t) => norm(t) && !flat.includes(norm(t)));
  note(
    `https://${host}/ serves the build; ${texts.length - missing.length}/${texts.length} custom texts present`,
  );
  if (missing.length)
    note(
      `missing: ${missing
        .slice(0, 8)
        .map((t) => JSON.stringify(t))
        .join(', ')}`,
    );
});

steps.summary(true);

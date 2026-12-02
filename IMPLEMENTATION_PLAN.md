# Page Flow Implementation Plan

> **For agentic workers:** Execute one task at a time with superpowers:subagent-driven-development (recommended) or superpowers:executing-plans. Track progress with the checkbox (`- [ ]`) lists. Before you start any task, read `docs/architecture.md`, `docs/contracts.md` and the whole phase that holds your task.

**Goal:** Take the existing Page Flow scaffold to a working MVP: brief → plan → generate → preview → chat edit → version → GitHub mirror → shared preview. Then add the visual editor (roadmap Phase 2).

**Architecture:** One Docker Compose stack on an 8 GB VPS: Caddy, a Next.js web app (UI and REST API), one Node worker (pg-boss jobs, agent runs, Docker control), a preview gateway and Postgres. Web and worker meet only in Postgres. Only the worker reaches Docker. Generated sites are React + TypeScript + Vite + Tailwind projects built from `lp-kit` components and run in hardened `lp-runtime` containers.

**Tech stack (fixed by the docs, add nothing):** TypeScript 6.0.x strict, Node 24, pnpm 12, Next.js 16 App Router, React, Tailwind, shadcn/ui, Postgres + Drizzle, pg-boss, `LISTEN/NOTIFY` + SSE, Better Auth (Google Workspace), Vercel AI SDK, `@babel/parser` + `recast` + Prettier, `unpdf`, `mammoth`, `sharp`, Docker (runc) through a socket proxy, Caddy, Vitest, ESLint 9.x, GitHub Actions, restic.

**Spec (source of truth):** [docs/architecture.md](docs/architecture.md) says _why_. [docs/contracts.md](docs/contracts.md) pins _what_ (names, env vars, ports, paths). This plan only sequences them. If this plan and the docs disagree, the docs win. Raise the conflict as a gap (section 4). Do not resolve it in code.

---

## 1. Global constraints

Every task includes these. They are copied from the docs.

- TypeScript strict everywhere. Packages build with `tsc` to `dist/` (ESM, NodeNext). Import them as `@page-flow/shared` and `@page-flow/db`.
- TypeScript stays on 6.0.x and ESLint on 9.x. Do not upgrade either.
- No new infrastructure: no Redis, no broker, no vector database, no registry, no headless browser on the VPS, no gVisor.
- Every `/api` route uses the `route()` wrapper in `apps/web/src/lib/api.ts`, except `auth/[...all]`, `health` and `webhooks/github`. `apps/web/src/lib/api-coverage.test.ts` enforces this.
- API bodies are JSON only, validated with Zod. Writes whose `Origin` is not `APP_URL` are rejected. GET has no side effects.
- Every route and every job checks project access with `assertProjectAccess` / `getProjectRole`. Every project table has `project_id` and is read through scoped queries.
- The worker has no HTTP API. Provider keys and the GitHub App key live only in the worker's environment.
- One writer per project: take `project_state` through `acquireProjectLease` / `releaseProjectLease` before writing workspace files or creating a version.
- `versions` history is linear (`UNIQUE (project_id, number)`, `UNIQUE (project_id, parent_id)`). Restore creates a new version. Nothing is rewritten.
- At most one running run per project (partial unique index `runs_one_active_per_project_uq`).
- Agent guardrails are enforced in code, not in prompts: no shell tool, no network tool, the path allow-list, 12 steps per run, 3 repair attempts, token/cost/time budgets per run, a daily budget per user.
- Project containers run non-root with a read-only root filesystem, no capabilities, no network (or, for a dev server, its own internal network that only the gateway joins), and memory and PID caps. They hold no secrets.
- Memory budget: at most 2 dev containers (512 MB each) and 1 build slot (1.2 GB) at a time.
- Each app parses its own env with Zod at startup and fails fast. Every new env var goes into `docs/contracts.md` and `.env.example` in the same PR.
- Comments explain _why_ only. A known limit gets `// shortcut: <the limit>, <when to upgrade>`.

## 2. Review focus

These are the failure modes the docs imply but no task's happy path tests. Each one is pinned by a test in the task named.

1. **Two writers at once.** A restore, draft commit or AI run starts while another holds the lease. Expected: the second one is refused with a clear message, and neither corrupts the workspace or the version chain. Today `POST .../versions/:n/restore` skips the lease and never updates `project_state`. _Test: P1.3._
2. **Worker dies or a run fails mid-edit.** Expected: the workspace matches the last version again (docs: "After a crash the workspace is rebuilt from the last version"; "restored to the last version"). Today it is left half-edited (`run.ts` shortcut). _Tests: P1.2, P6.5._
3. **Preview built from the wrong files.** A later edit lands before an earlier version's build runs. Expected: version N's build contains exactly version N's manifest. Today the build uses the live workspace (`preview-build.ts` shortcut). _Test: P1.4._
4. **Hostile client material.** Polyglot files, SVG with script, oversized PDF/DOCX, prompt injection in the brief. Expected: parsing happens only in a no-network one-shot container, SVG is sanitised, images are re-encoded, and injected text never widens the tool set. _Tests: P3.1, P3.2, P10.3._
5. **Budget crossed mid-run, or a user over the daily budget.** Expected: the run stops, the workspace is restored, and the user sees why. Today only per-run budgets exist. _Tests: P6.6, P6.5._

---

## 3. Current baseline (Phase 10 stack on `main` at `37edcbd`)

Agents must **extend** this code, not rebuild it. `git log --oneline 52b905a..371e6f6` lists the Phase 7–11 commits (W0, P7.1–P7.3, P8.1–P8.3, P9a.1–P9a.3, P11.1–P11.3, P11.5, P6.7); `git log --oneline 5f7110f..6d9f66d` lists the Phase 6 commits (W0, P6.1–P6.6); `git log --oneline 2755798..385e9da` lists the Phase 5 commits (the Phase 4 baseline record, the D7 decision and amendments, P5.1–P5.2 with their review fixes); `git log --oneline b091d9e..2755798` lists Phase 4 and `git log --oneline 5e4713e..b091d9e` lists Phase 3.

Phase 0 recap: `phase-0` added `.gitattributes` (LF checkout, so `prettier --check` passes on Windows), the VPS host checks and the D1–D19 owner table in `docs/architecture.md`. P0.2(c) is re-measured in P2.5. CI on `main` is not yet verified (nothing has been pushed).

Phase 1 recap (P1.1–P1.5): `createVersion` and `readVersionFiles` in `packages/db/src/versions.ts` are the only version writer and reader. `apps/worker/src/workspace/materialize.ts` (`materializeVersion`, `resetWorkspace`) rebuilds a workspace from a version; the `workspace-reset` job, orphaned-run recovery and `handleRun`'s catch path use it. Restore goes through the lease (`apps/web/src/lib/restore.ts`, 409 `project_busy` / `restore_assets_missing`, D20). `handlePreviewBuild` builds each version in its own `${WORKSPACES_DIR}/.builds/<slug>/<n>-<jobId>/`. Assets are mounted read-only into the worker (D5).

Phase 2 recap (P2.1–P2.4; D2, D3, D4, D22): `@page-flow/shared` has the catalogue contract (`kitVersionSchema`, `catalogSchema`, `themeTokensSchema`). Projects store an exact kit version from web's `LP_KIT_VERSION`. `lp-runtime:<kit-version>` has the kit preinstalled; `infra/kits.json` lists the versions. `infra/project-template/` carries the custom-section ESLint guard. The worker loads `${KITS_DIR}/<kitVersion>/catalog.json` (`loadCatalog`, `validateProps`, `runtimeImage` in `apps/worker/src/kit/catalog.ts`). P2.5 (memory check) is still open.

Phase 3 results (P3.0–P3.5; D6, D15 and D20 decided in `docs/architecture.md`):

- **Contracts (P3.0).** `@page-flow/shared` exports `pageBriefSchema`/`PageBrief`/`PAGE_BRIEF_SCHEMA_VERSION` (D6, strict, v1 never changes), `parsedDocSchema`/`ParsedDoc`, `intakeRunInputSchema`/`IntakeRunInput`, `ASSET_STATUSES` and `JOBS.assetProcess` with `assetProcessPayloadSchema`. Migration `0001_asset_status_run_input.sql` adds `assets.status` (`pending` | `ready` | `failed`), `assets.processed_hash`, `assets.processed_mime` and `runs.input`.
- **Intake image (D15).** `infra/intake-image/` builds `page-flow-intake` (`unpdf`, `mammoth`, `sharp`; own lockfile; `npm test` with fixtures in CI; built in `deploy.yml`, no registry). Commands `parse` and `process`. The worker runs it through the image variant of `runOneShot`: network `none`, read-only rootfs, uid 1000, `CapDrop: ALL`, no secrets, memory and PID caps, timeout, `Mounts` (a missing source fails), stdout kept apart from stderr and capped. Worker env adds `INTAKE_IMAGE` and `ASSETS_HOST_DIR` (both required).
- **Upload hardening (P3.1, D20).** `POST /api/projects/:id/assets` stores the raw upload at `${ASSETS_DIR}/raw/<projectId>/<hash>.<ext>`, creates `processed/<projectId>/` and enqueues `asset-process`; web decodes nothing. `handleAssetProcess` (`apps/worker/src/jobs/asset-process.ts`) runs `process` with the raw file read-only and `processed/<projectId>/` as the only writable mount, then re-reads the output, re-hashes and sniffs it, and sets `ready` with `processed_hash`/`processed_mime` or `failed`. SVGs are rasterised to PNG; EXIF is stripped; appended payloads are dropped. PDF/DOCX become `ready` after a sniff in the worker, with no `processed_hash`.
- **Parse (P3.2).** `parseUploads(ctx, { projectId, assetIds })` in `apps/worker/src/jobs/intake-parse.ts` binds each `ready` raw upload read-only at `/in/<assetId>` (path checked against the project), runs `parse` and validates `ParsedDoc[]`. Errors carry fixed text; no document content is logged.
- **Brief route (P3.3).** `PUT /api/projects/:id/brief` validates `{ content: pageBriefSchema }` (`apps/web/src/lib/briefs.ts`) and appends a revision.
- **Intake run (P3.4).** `POST /api/projects/:id/runs` with `kind: 'intake'` takes `text` and/or `assetIds`, rejects ids that are not `ready` assets of the project with 400 `invalid_assets`, and stores the input in `runs.input`. `runIntake` (`apps/worker/src/agent/intake.ts`) uses role `fast`, or `vision` when processed images are attached (re-hashed before sending). One structured-output call with no tools, the client material JSON-encoded as data, at most `MAX_REPAIRS = 3` repairs with the validation errors. Asset ids the model writes that are not `ready` in this project are dropped. `appendBriefRevision` in `@page-flow/db` writes the next revision; a concurrent brief edit fails the run (23505). Run events and logs carry no client content or model error text.
- **Brief UI (P3.5).** `brief-panel.tsx` on the project page: paste text, upload files, poll `GET /api/projects/:id/assets` (only `ready` assets) until uploads are processed, start intake, follow the run stream, then view and edit the brief with field errors, a stale-view check and an unsaved-edit guard. Polling uses an abortable timeout chain.
- Tests: 336 on `phase-3` with `TEST_DATABASE_URL` set (250 pass and 86 skip without it), plus 11 in `infra/intake-image`.

Phase 4 results (P4.1–P4.3; D19 decided in `docs/architecture.md`):

- **Page spec contract (P4.1).** `@page-flow/shared` exports `pageSpecSchema`/`PageSpec` (`PAGE_SPEC_SCHEMA_VERSION = 1`, strict, 1–30 sections, props JSON ≤ `PAGE_SPEC_MAX_PROPS_JSON` = 20 000 chars, theme ≤ 10 groups × 50 tokens), `pageSpecSectionSchema`, `specThemeTokenSchema` (`original` keeps a contrast-changed brand colour) and the run events `contrast_adjusted`/`contrast_fallback`. `insertPageSpec` in `@page-flow/db` re-parses the spec, checks the brief belongs to the project and inserts a `proposed` row.
- **Plan run (P4.2).** `runPlan`/`planSpec` in `apps/worker/src/agent/plan.ts`, role `planner`: one outline call (sections from `Catalog.components`, brand colour → `color` token mappings), then one call per section validated with `validateProps`, one repair per answer and at most `MAX_REPAIRS = 3` per run. `MAX_SECTIONS = MAX_STEPS − 1 − MAX_REPAIRS` = 8 keeps a plan inside the 12-call guardrail. Every call is written to `llm_calls`; a call that fails before the provider reports usage is recorded at zero tokens. D19 contrast in `apps/worker/src/agent/contrast.ts` (`brandTheme`): text tokens 4.5:1 and other tokens 3:1 against the kit background, a recoloured fill's foreground token (paired by name) 4.5:1 against the fill; lightness is stepped, else the kit default is used. Run events and logs carry no brief content or provider error text.
- **Plan review UI (P4.3).** `plan-panel.tsx` shows the latest `proposed` spec's sections and props and the contrast changes (from the plan run's events), starts a plan or re-plan, and approves through `POST /api/projects/:id/plan/:specId/approve`, sent at most once per spec (a 404 is not retried).
- Tests: 383 on `phase-4` (292 pass and 91 skip without `TEST_DATABASE_URL`).

Not verified in Phase 4: the DB integration tests (no throwaway Postgres could be started for the Phase 4 baseline check; podman could not pull images), and the manual UI run against a real model on local compose, which is left to a human.

Phase 5 results (P5.1–P5.2; D7 decided in `docs/architecture.md`):

- **Template engine (P5.1).** `renderPage(spec, catalog)` in `apps/worker/src/generate/render.ts` is async and resolves to two files: `src/App.tsx` (kit components as named imports from `@page-flow/lp-kit`, literal props only) and `src/theme.css` (Tailwind v4 `@theme` block, `--<group>-<token>: <value>;`), both formatted with Prettier (now a worker runtime dependency). It re-parses the spec, rejects `__proto__` keys and theme names or values that could break out of CSS, and is deterministic.
- **Generate job (P5.2).** `runGenerate` in `apps/worker/src/jobs/generate.ts`, wired in `handleRun` (`apps/worker/src/jobs/run.ts`) under the lease: the project's latest `approved` spec (none or invalid → the run fails) plus the template files with the exact kit version in `package.json` become a version through `createVersion({ source: 'generate' })`; then `resetWorkspace`, `version_created`, and `preview-build` and `github-sync` are enqueued. Render errors keep only the first line, so no spec content reaches run events; failures log the error name only.
- **Template.** `infra/project-template/src/index.css` (`@import "tailwindcss"`, `@import "./theme.css"`, `@source` for the kit in `/node_modules`), imported by `src/main.tsx`.
- Tests: 408 on `phase-5` (315 pass and 93 skip without `TEST_DATABASE_URL`).

Not verified in Phase 5: the DB integration tests (run without `TEST_DATABASE_URL`), and the generated project has not been compiled with real `tsc`, ESLint or Tailwind; that needs the end-to-end run with the real kit.

Phase 6 results (W0, P6.1–P6.6; D8 and D16 decided in `docs/architecture.md`):

- **Decisions and schema (W0).** D8 keeps the per-run limits (12 steps, 400k tokens, $2, 5 min) and adds `DAILY_BUDGET_USD` = $10 per user; the $25 team alert stays. Budgets are tabled in `docs/contracts.md`. Migration `0002_project_notes_summary.sql` adds nullable `projects.standing_notes` and `projects.chat_summary` (D16). `userSpendTodayUsd` in `@page-flow/db` sums `llm_calls.cost_usd` since 00:00 UTC over runs the user created.
- **AST edits (P6.1).** `apps/worker/src/ast/` (`@babel/parser`, `recast`, Prettier): `addSection`, `updateProps`, `removeSection`, `moveSection`, `setThemeTokens`. Only the edited node is reformatted; a target that does not match, or props built from an expression, throws `AstEditError` with a code.
- **Read tools (P6.2).** `get_catalog`, `get_component` (from `loadCatalog`) and `list_assets` (this project's `ready` images only), in `apps/worker/src/agent/read-tools.ts`.
- **Checks (P6.3).** `runChecks` in `apps/worker/src/sandbox/checks.ts` runs `tsc --noEmit` and ESLint offline in the build slot and returns `file:line:col` errors (at most 50). The input-less `run_checks` tool emits `check_result`; the run's abort signal kills the check container.
- **Structured tools (P6.4).** `add_section`, `update_props`, `remove_section`, `move_section`, `set_theme_tokens` (`structured-tools.ts`). Kit props are checked with `validateProps` and need no `run_checks`; any `edit_file`, `create_file` or custom section makes `finish` refuse until a passing `run_checks` covers it. `SYSTEM_RULES` prefers structured tools. The model gets exactly 13 tools.
- **Repair and failure (P6.5).** A run stops after the first failed check plus 3 repairs, with the errors in the run failure. Any failed edit run renews the lease and calls `resetWorkspace`; if that fails or the lease is lost, it enqueues `workspace-reset`. No version is created.
- **Budget and context (P6.6).** `handleRun` refuses a non-`generate` run before any model call once the creator's spend today is over $10, with a message on the stream. The edit prompt follows the documented order with a cache breakpoint after the catalogue and project summary (brief, theme tokens, file tree, standing notes), then files in play, `chat_summary`, the last 6 turns and the previous edit run's failed `check_result`. After a successful edit run, and after the lease is released, the `fast` model refreshes `chat_summary`; a failed refresh is logged by error name only.
- Tests: 475 on `phase-6`, all passing with `TEST_DATABASE_URL` set (DB integration tests included). Not verified: `run_checks` against a real runtime image and kit, and a real-model edit run; Docker and the model are mocked.
- P6.7 (retry on another model) was decided in D23 and landed with Phase 7–11.

Phase 7–11 results (W0, P7.1–P7.3, P8.1–P8.3, P9a.1–P9a.3, P11.1–P11.3, P11.5, P6.7; D10–D13, D17 and D23 decided in `docs/architecture.md`):

- **Decisions and schema (W0).** `JOBS.prune`, `OPENAI_API_KEY` (worker only) and migration `0003_retry_model_share_version_prune.sql` (`runs.ai_model_id`, `runs.retry_of_run_id`, `share_links.version_id`, `deployment_status` value `pruned`, unique `github_repos (owner, name)`).
- **GitHub mirror (P7.1–P7.3).** `apps/worker/src/github/client.ts` (App JWT, cached installation token). `repo-create` creates an empty private repo with `auto_init` (D3: no template repo), adopts only its own repo on a 422 and enqueues `github-sync`. `github-sync` pushes pending versions in order through the Git Data API with a `Builder-Version: <n>` trailer and resumes after a failure. The project page shows a synced / pending / out-of-sync badge with developer instructions and no Import action (D10).
- **History, sharing, pruning (P8.1–P8.3).** History panel (version list, versioned preview link, restore with the `project_busy` message) and sharing panel (create and revoke share links, token shown once, public/private toggle). Share links store `version_id`; the daily `prune` job (03:30 UTC) deletes preview builds and `run_events` older than 30 days, keeping builds pinned by a live share link (D12) and the `current` target.
- **Providers and registry (P9a.1–P9a.3).** `resolveModel` builds Anthropic and OpenAI (Responses API) models; DeepSeek is refused for `vision`, unknown providers are refused. The `provider-smoke` CI job runs one tool-call round trip on OpenAI and skips without the secret or model variable. `pnpm --filter @page-flow/db admin` adds, enables and disables models, maps roles, and adds or removes project members; every change writes `audit_log` (`model.change`, `member.change`).
- **Operations (P11.1–P11.3, P11.5).** `run_events` pruning in `prune`; README runbook for log rotation, weekly Docker prune (`infra/backup/docker-prune.sh`), unattended upgrades, swap and firewall; alert thresholds tabled in `docs/contracts.md` with the de-duplication window tested; the worker drains for 120 s inside a 150 s `stop_grace_period`, after `migrate`.
- **Retry on another model (P6.7, D23).** `POST /api/projects/:id/runs` with `{ kind: 'edit', retryOfRunId, aiModelId }`, checked in the route (error codes in `docs/contracts.md`); the run's model is fixed at start and the workspace is rewritten from the base version first. No retry button in the UI yet.
- Tests: 566 on `phase-7-11`, all passing with `TEST_DATABASE_URL` set (57 files). GitHub, OpenAI and Anthropic are mocked.

Phase 10 results (P10.0–P10.6; D24 recorded open, D25 applied for owner confirmation; P10.7 review still open):

- **D20 asset path (P10.0).** `createVersion({ assets })` adds `public/assets/<processed_hash>.<ext>` only for `ready` images of the project (`VersionAssetError` otherwise). `readManifestAsset` (`apps/worker/src/workspace/assets.ts`) is the one reader for `materializeVersion` and `github-sync`: `processed/<projectId>/`, regular files only (lstat plus `O_NOFOLLOW`), sha256 re-checked. Restore writes the target manifest exactly. No caller passes assets yet (D24).
- **Session and origin (P10.1).** `session-origin.test.ts`: `__Host-` cookies, 403/415 on every mutating route, a static scan for writes in GET handlers. Better Auth's own Origin/CSRF check is now forced on (it was off under `NODE_ENV=test`).
- **Preview isolation (P10.2).** `preview-isolation.test.ts` (sandbox tokens, iframe source, `preview-auth` targets, builder `frame-ancestors 'none'`, a `postMessage` tripwire). The gateway handler moved to `server.ts` (`createGateway`); `server.test.ts` checks CSP and `noindex` on every dev, preview and share response.
- **Agent guardrails (P10.3).** `editTools()`/`EDIT_TOOL_NAMES` (a 14th tool throws), structured-tool symlink, escape and import-source tests, and an injection brief through a mocked run.
- **Containers (P10.4).** `apps/worker/dist/smoke/container-inspect.js`, a manual step in the README, with its rules unit-tested in `container-checks.ts`.
- **Secrets and access (P10.5).** The compose secret table covers every secret; `minRole` on every `projects/[id]` handler; `loadProject` in the six project jobs; `store: false` for OpenAI (D25).
- **Audit (P10.6).** `auth.sign_in` and `auth.sign_in_refused` (no email) from Better Auth hooks; the action table is in `docs/contracts.md`.
- Tests: 790 on the P10.6 branch, all passing with `TEST_DATABASE_URL` set (68 files; 606 pass and 184 skip without it), plus the manual container check.

Remaining gaps after Phase 10:

- P10.7 (independent security review over the diff since `a23be45`) is signed off; see `docs/reviews/p10.7-security-review.md`.
- D24 is decided and wired (P12a): `run.ts` (edit) and `generate.ts` call `createVersion({ assetsFromSources: true })`, and an edit run resets the workspace after writing its version so the dev preview gets the image bytes.
- D25 (`store: false`) needs owner confirmation; the `provider-smoke` job exercises it once its secret and model variable exist.

Remaining gaps after Phase 7–11:

- MVP gate scripts (P12a): `infra/e2e/golden-path.mjs`, `infra/e2e/drills.mjs` and the local stack `infra/e2e/compose.e2e.yaml` (README "Running the MVP gate"). The VPS run is the remaining P12 work; it needs a valid model key (the local rehearsal stopped at a 401 for every model step).
- P8.4 is done per D26 (P12a): at `MAX_DEV_CONTAINERS` a new session falls back to the built preview and no dev container is stopped; web learns it from `project_state.dev_slot` (migration `0004`).
- ~~`materialize.ts` and `github-sync` still read the pre-D20 layout~~ Done in P10.0.
- ~~The OpenAI Responses API `store` default~~ Set to `false` in P10.5 (D25).
- The owner must set the `OPENAI_API_KEY` Actions secret and the `OPENAI_SMOKE_MODEL` repository variable; until then the smoke job skips.
- Alert thresholds other than the $25 daily spend are the code's existing values and are not owner-confirmed.
- Not done live: a deploy while an edit run is active (P11.5 is verified by tests only), and a run against real GitHub.
- `lp-runtime:<kit-version>` images for kit versions no longer in `infra/kits.json` are not pruned by the weekly job; remove them by hand.
- P11.4 (backup restore drill) and P11.6 (week-1 memory measurement) are human tasks; P9b is out of scope for this round.

Phase 14 results (P14.1–P14.6 on `feat/figma-import`, P14.7 on `main`; D29 decided and amended, D30 decided in `docs/architecture.md`):

- Exists and is tested: the Figma contracts, migration `0006` and DB helpers (P14.1); the worker client, fetch, cache, normalisation and image downloads (P14.2); the mapping run and the D29g follow-up edit run (P14.3); the token routes, import route, asset content route and UI (P14.4); the live smoke `apps/worker/src/smoke/figma-smoke.ts` with the `figma-smoke` CI job, `FIGMA_SMOKE_TOKEN`/`FIGMA_SMOKE_URL` in `.env.example`, `docs/contracts.md` and `infra/check-compose-secrets.mjs` (no service may hold the token), and the report-only mapping eval `apps/worker/src/figma/eval/mapping-eval.ts` with hand-labelled targets (P14.5). Both scripts skip with exit 0 without their inputs and are unit-tested on the fixtures with a fake `fetch` and a scripted model.
- Not verified live: there is no real Figma token or sample frame yet, so the smoke has only ever skipped and `FIGMA_DOWNLOAD_HOSTS` is not yet confirmed against the real API; the three fixtures (`saas-landing`, `portfolio`, `event`) are synthetic, hand-written in the documented shapes; the real-model mapping eval has not been run (the local Anthropic key is invalid), and its labels are against the fixture kit, whose only component is `Hero`. The owner must set the `FIGMA_SMOKE_TOKEN` Actions secret and the `FIGMA_SMOKE_URL` repository variable, supply real frames to re-record the fixtures, and run the eval with a valid key; D14 still sets no threshold.
- Integration: a cross-lane test (`apps/worker/src/figma-import.integration.test.ts`) runs the real fetch, mapping, generate and follow-up on all three fixtures and checks that no token or design string reaches logs or run events. It found two seam bugs, both fixed: web now creates `processed/<projectId>/` when an import starts, and importing the fetch no longer builds the Docker client. Custom-section data is stored on the import (migration `0007`), not read from the pruned cache.
- P14.6 review (independent, no high findings): fixed in this phase are the follow-up edit run starting once per import (it used to restart on every regenerate), the render read with `readManifestAsset`'s checks and a size cap, the `prune` of leftover `.figma/` folders, and each image container cut to the time left before the import deadline. Open: D30 (Figma text reaching the follow-up edit run, which can write `src/App.tsx` outside the ESLint guard), to be decided before the first client Figma import. Accepted: the mapping eval still sets placeholder worker env before import, because the plan helpers it reuses read env at load.
- P14.7 (reliability, before the first real Figma run): optional styles, degrade-not-fail over the caps (12 sections with the rest merged, wrapper unwrap, the first 29 fills, no render), `CANVAS` refused, `quota_exhausted` for a long `Retry-After`, no separate version call, token scopes in Settings, and D30 decided as (1) + (3). Still not verified live (no token or real frames).

Known limits (Phase 5):

- The worker reads the project template from `PROJECT_TEMPLATE_DIR` (default `/opt/page-flow/project-template`, the Dockerfile path); set it to `infra/project-template` for host `pnpm dev`.
- `handleRun` re-checks that the run creator still has role `member` before any work (denied runs fail with no workspace or version change). Jobs whose payloads carry no user (sandbox-start, preview-build, github-sync, repo-create, workspace-reset, asset-process) still do no access check of their own (reviewed in P10.5: they carry no user, so there is nothing to check; each now loads its project and stops when it is gone).

Known follow-ups:

- Materialisation and GitHub sync re-verify `processed_hash` and refuse symlinks (P10.0). A future asset-serving route must use `readManifestAsset` or the same checks.
- Retry in the brief UI does not requeue a `failed` asset.
- A hung asset-list request stops polling with no timeout message.
- Manual acceptance checks are pending: a PDF plus pasted text through the UI on local compose gives brief revision N+1; `docker inspect` of the parse container shows `NetworkMode: none`, `ReadonlyRootfs: true` and no env secrets; `docker events --filter label=page-flow.kind=oneshot` shows it created and removed.

Accepted residual risk (Phase 2): the template lint does not catch `window[name]` with a variable `name`, or quoted keys such as `{ 'fetch': f }`. The real control is that project containers have no network.

Open for later: the VPS `.env` needs `LP_KIT_VERSION`, `INTAKE_IMAGE` and `ASSETS_HOST_DIR` (and `OPENAI_API_KEY` once OpenAI is used).

| Area                 | Exists and is tested                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Stubbed or missing                                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Monorepo and tooling | pnpm workspace, `tsconfig.base.json`, ESLint, Prettier, Vitest, `ci.yml`, `deploy.yml`, `health.yml`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | —                                                                                                                                                  |
| `@page-flow/shared`  | Constants, `runEventSchema`, `JOBS`/`JobPayloads` (incl. `workspaceReset`, `prune`), `workspaceResetPayloadSchema`, slug regex, `parsePreviewHost`, preview tokens, `hashToken`, `newOpaqueToken`, `kitVersionSchema`, `catalogSchema`/`catalogComponentSchema`, `themeTokensSchema`, `pageBriefSchema`, `parsedDocSchema`, `intakeRunInputSchema`, `ASSET_STATUSES`, `assetProcessPayloadSchema`, `pageSpecSchema`/`pageSpecSectionSchema`/`specThemeTokenSchema`, `contrast_adjusted`/`contrast_fallback` events                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | —                                                                                                                                                  |
| `@page-flow/db`      | Full schema for every table in the data model, `0000_init.sql`, `0001`–`0003` migrations, access helpers, admin registry and member helpers with the `admin` CLI (D11), `userSpendTodayUsd`, lease, `appendRunEvent`, `audit`, `createVersion`, `readVersionFiles`, `appendBriefRevision`, `insertPageSpec`, integration tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Callers of `createVersion({ assets })` (D24)                                                                                                       |
| Web API              | Every route in the API table. `route()` wrapper (Origin, JSON-only, session, role). SSE with `Last-Event-ID`. Upload with type sniffing, stored raw and queued for `asset-process` (D20). `GET /api/projects/:id/assets` lists `ready` assets. `PUT` brief validated with `pageBriefSchema`. Intake run input (400 `invalid_assets`). Google Workspace domain check. `__Host-` cookies. Restore under the lease through `createVersion` (409 `project_busy` / `restore_assets_missing`). Share links store `version_id`. Edit retry on another model (D23)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `edits` and `draft/commit` return 501 (roadmap Phase 2). API error responses are not in contracts (D21). No route serves asset bytes yet (Phase 5) |
| Web UI               | Sign-in, project list and create, workspace page (chat, run stream, iframe preview with device widths), brief panel (paste text, upload and poll, start intake, view and edit the brief), plan review (sections, props, contrast changes, plan/re-plan, approve once), history (versions, versioned preview links, restore), sharing (share links, public/private toggle), GitHub sync badge                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No-free-slot fallback (P8.4), retry button (P6.7)                                                                                                  |
| Worker               | Queues and retries, `edit` agent loop (`read_file`, `edit_file`, `create_file`, `finish`), path guard (incl. `public/assets/` deny), per-run budgets, `llm_calls` logging, hardened Docker, dev-slot cap of 2 (no eviction, D26), idle reaper, alerts cron, graceful drain. Materialiser, `workspace-reset` job, orphaned-run and failed-run workspace reset, preview build from a per-job directory, assets read-only. `KITS_DIR` catalogues, `loadCatalog`, `validateProps`, `runtimeImage`; dev and one-shot containers run `${LP_RUNTIME_IMAGE}:<kitVersion>`. `intake` runs (`runIntake`), `parseUploads`, `asset-process` job, image one-shot in `${INTAKE_IMAGE}`. `plan` runs (`runPlan`, at most 8 sections, D19 `brandTheme` contrast checks). `generate` runs (`renderPage`, `runGenerate`, D7). `edit` runs with the 13-tool set (AST structured edits, read tools, `run_checks` with 3 repairs), restore on any failed run, daily per-user budget, ordered context and `chat_summary`. Provider-neutral `resolveModel` (Anthropic, OpenAI Responses), model fixed per run and D23 retry, `repo-create` and `github-sync` through the GitHub App, daily `prune` job, drain inside the stop grace period | Asset callers in `run.ts`/`generate.ts` (D24)                                                                                                      |
| Gateway              | Preview access flow, share links, cookie, static serving, dev proxy, CSP, `noindex`, tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | — (verify in P10)                                                                                                                                  |
| Infra                | Compose with 4 networks and memory limits, assets mounted read-only into the worker, Caddy with DNS wildcard certificates, `lp-runtime:<kit-version>` with the kit preinstalled and pnpm cached for offline builds (fixture kit `0.0.0-fixture`), `infra/kits.json`, `infra/project-template/` with the custom-section ESLint guard and its offline check script (CI), `infra/intake-image/` (`page-flow-intake`, tests in CI, built in `deploy.yml`), backup script, weekly Docker prune script, compose secret check, `provider-smoke` CI job                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Real `lp-kit` versions (kit workstream), memory check (P2.5), restore drill (P11.4), week-1 memory (P11.6)                                         |

---

## 4. Gaps and decisions (resolve before the blocked phase starts)

The docs leave these open. Agents **must not** pick an answer on their own. A human owner records each decision in `docs/architecture.md` or `docs/contracts.md`, and the blocked phase starts only after that. A "suggested default" is a starting point for that discussion, not an approved decision.

| ID  | Gap or ambiguity                                                                                                                                                                                                                                                                                                                                                                                                    | Blocks                                       | Suggested default to discuss                                                                                                                                                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | The roadmap (4 phases, 3 gates, week numbers), the chat edit flow diagram and the Figma pipeline diagram are embedded images. Their text is not in the repo.                                                                                                                                                                                                                                                        | Gate criteria in P12                         | **Deferred** (`docs/architecture.md`, 2026-11-27): until the owner supplies the diagrams, the P12 list is the gate                                                                                                                                                                                            |
| D2  | **How `lp-kit` is distributed and consumed.** Where it lives, how a version is published, how the worker reads the catalogue (name, when to use, prop schema, example props) and the Zod schemas. Zod schemas are code, so the worker needs either the package or an exported JSON Schema.                                                                                                                          | P2, P4, P5, P6                               | **Decided** (`docs/architecture.md`): npm package `@page-flow/lp-kit` on GitHub Packages; worker reads `catalog.json` and `tokens.json` per version from `${KITS_DIR}`                                                                                                                                        |
| D3  | **Source of the project template files** (`index.html`, `main.tsx`, `vite.config` with `server.fs.allow`, tsconfig, ESLint config that bans network/eval in `src/sections/custom/`). The docs name a GitHub "template repo". Generate must not depend on GitHub being up.                                                                                                                                           | P2, P5, P7                                   | **Decided** (`docs/architecture.md`): template in this repo at `infra/project-template/`, copied into v1 by `generate`                                                                                                                                                                                        |
| D4  | `projects.kitVersion` defaults to `'latest'`, but the docs require a **pinned** kit version. `LP_RUNTIME_IMAGE=lp-runtime:latest` conflicts with `lp-runtime:<kit-version>`.                                                                                                                                                                                                                                        | P2                                           | **Decided** (`docs/architecture.md`): pinned `LP_KIT_VERSION` stored on create; worker runs `${LP_RUNTIME_IMAGE}:${project.kitVersion}`                                                                                                                                                                       |
| D5  | **Worker access to assets.** The contracts give `ASSETS_DIR` to web only. The worker needs it for intake parsing, `list_assets` and materialising `public/assets/<hash>.<ext>`.                                                                                                                                                                                                                                     | P1, P3                                       | **Decided** (`docs/architecture.md`): mount assets read-only into the worker                                                                                                                                                                                                                                  |
| D6  | **Page Brief shape.** "Structured Page Brief" has no schema.                                                                                                                                                                                                                                                                                                                                                        | P3, P4                                       | **Decided** (`docs/architecture.md`, 2026-11-24, delegated): strict `pageBriefSchema` in `@page-flow/shared`, `PAGE_BRIEF_SCHEMA_VERSION = 1`                                                                                                                                                                 |
| D7  | **Template engine** for `generate`. Only "a template engine, not a model" is specified.                                                                                                                                                                                                                                                                                                                             | P5                                           | **Decided** (`docs/architecture.md`, 2026-11-25, delegated): plain TypeScript in `apps/worker/src/generate/render.ts`, literal props only, Tailwind v4 `src/theme.css`, formatted by Prettier                                                                                                                 |
| D8  | **Budget numbers.** The code has per-run defaults (12 steps, 400k tokens, $2, 5 min) and a $25 daily alert. The docs give no numbers. The daily budget per user is unspecified.                                                                                                                                                                                                                                     | P6                                           | **Decided** (`docs/architecture.md`, delegated): per-run 12 steps, 400k tokens, $2, 5 min; `DAILY_BUDGET_USD` $10 per user (table in `docs/contracts.md`)                                                                                                                                                     |
| D9  | **Draft idle commit (30 s).** Which process owns the timer? `JOBS` has no draft job.                                                                                                                                                                                                                                                                                                                                | P13                                          | **Deferred** (`docs/architecture.md`, 2026-11-28): P13 is after the MVP gate                                                                                                                                                                                                                                  |
| D10 | **"Import" button vs "no inbound GitHub sync"** in the MVP exclusions. The docs say both.                                                                                                                                                                                                                                                                                                                           | P7                                           | **Decided** (`docs/architecture.md`, 2026-11-25): "Out of sync" badge with written instructions; no Import action                                                                                                                                                                                             |
| D11 | **Member and model management.** There is no API for adding project members, and no way to set `ai_models` / `model_roles` (yet "model changes" are audited and "template admin UI" is excluded).                                                                                                                                                                                                                   | P9, P12                                      | **Decided** (`docs/architecture.md`, 2026-11-25): admin-only CLI in `packages/db` (`model.change`, `member.change` audited); no admin UI                                                                                                                                                                      |
| D12 | **Release tags and "publishes".** The docs keep builds with a release tag and audit "publishes", but no flow creates a release.                                                                                                                                                                                                                                                                                     | P8                                           | **Decided** (`docs/architecture.md`, 2026-11-25): a build is kept while a live share link points at its version; no release tags                                                                                                                                                                              |
| D13 | **Second provider for the CI smoke test** (OpenAI, Gemini or DeepSeek), and where its key lives in CI.                                                                                                                                                                                                                                                                                                              | P9                                           | **Decided** (`docs/architecture.md`, 2026-11-25): OpenAI via `@ai-sdk/openai` (Responses API), `OPENAI_API_KEY` worker-only; CI secret, smoke job skips without it                                                                                                                                            |
| D14 | **Eval set pass thresholds** (build pass rate, schema validity, steps, cost, latency).                                                                                                                                                                                                                                                                                                                              | P9, P12                                      | **Deferred** (`docs/architecture.md`, 2026-11-28): P9b is out of this round; set after the first eval baseline                                                                                                                                                                                                |
| D15 | **Where intake parsers run.** "A one-shot container" is specified, but `unpdf`/`mammoth`/`sharp` are not in `lp-runtime`.                                                                                                                                                                                                                                                                                           | P3                                           | **Decided** (`docs/architecture.md`, 2026-11-24, delegated): image `page-flow-intake` from `infra/intake-image/` (`INTAKE_IMAGE`), run only through `runOneShot`; SVGs rasterised to PNG                                                                                                                      |
| D16 | **Rolling chat summary and project "standing notes"** have no table.                                                                                                                                                                                                                                                                                                                                                | P6                                           | **Decided** (`docs/architecture.md`, delegated): `projects.standing_notes` and `projects.chat_summary` (migration `0002`)                                                                                                                                                                                     |
| D17 | Pruning `run_events` and previews (30 days) and the weekly Docker prune have no scheduled owner.                                                                                                                                                                                                                                                                                                                    | P11                                          | **Decided** (`docs/architecture.md`, 2026-11-25): daily worker cron `prune` (30 days); weekly host cron Docker prune next to backups                                                                                                                                                                          |
| D18 | Project deletion, rename and slug change are not specified.                                                                                                                                                                                                                                                                                                                                                         | —                                            | **Deferred** (`docs/architecture.md`, 2026-11-28): not in the MVP                                                                                                                                                                                                                                             |
| D19 | Contrast check threshold ("contrast is checked in code").                                                                                                                                                                                                                                                                                                                                                           | P4                                           | **Decided** (`docs/architecture.md`, 2026-11-25, delegated): WCAG AA 4.5:1 text / 3:1 large text and UI; adjust lightness, else kit default; events `contrast_adjusted` / `contrast_fallback`                                                                                                                 |
| D20 | **How uploaded assets enter a version's manifest**, and what the manifest value for a `public/assets/` path is. `createVersion` currently rejects `public/assets/` files. Restore refuses with 409 `restore_assets_missing` when a target has assets that the latest version lacks.                                                                                                                                 | P3, P5                                       | **Decided** (`docs/architecture.md`, 2026-11-24, delegated): raw uploads never served; `process` container writes `processed/<projectId>/<sha256>.<ext>`; manifest value = `processed_hash`                                                                                                                   |
| D21 | `docs/contracts.md` has no section for API error responses (`project_busy`, `restore_assets_missing`).                                                                                                                                                                                                                                                                                                              | —                                            | **Resolved** (2026-11-28): `docs/contracts.md` "API error responses"                                                                                                                                                                                                                                          |
| D22 | In the offline `lp-runtime`, a generated project whose `package.json` sets `packageManager: pnpm@…` hung on `pnpm build`.                                                                                                                                                                                                                                                                                           | P2 (project template, D3)                    | **Decided** (`docs/architecture.md`): no `packageManager` in the template; `lp-runtime` sets `PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false` (amended 2026-11-24: pnpm 12.18 rejects the package-manager-version setting; dependency verification caused the hang)                                                 |
| D24 | **Which assets go into a version.** D20 fixes the manifest entry (`public/assets/<processed_hash>.<ext>` → that sha256) and `createVersion({ assets })` now accepts it (P10.0), but nothing says which assets a `generate` or `edit` run passes. `list_assets` tells the model to write `/assets/<hash>.<ext>`, so without an answer an image the model adds is a broken link in the preview, the build and GitHub. | P10.0 callers (`run.ts`, `generate.ts`), P12 | **Decided** (`docs/architecture.md`, 2026-11-27, delegated): `createVersion({ assetsFromSources: true })` scans the new manifest's sources for `/assets/<sha>.<ext>`; each must be a `ready` image of the project, the manifest's assets become exactly that set; anything else fails the run with fixed text |
| D25 | **OpenAI Responses API data retention.** The Responses API stores requests by default (`store` unset means stored), so client briefs and code sent to OpenAI would stay on OpenAI's side.                                                                                                                                                                                                                           | P9a, P10.5                                   | **Decided** (`docs/architecture.md`, 2026-11-27, delegated): `store: false` confirmed                                                                                                                                                                                                                         |
| D26 | **No free dev slot (P8.4).** At `MAX_DEV_CONTAINERS` the worker evicted the least recently used dev container, and web had no way to learn that slots were full.                                                                                                                                                                                                                                                    | P8.4, P12.2                                  | **Decided** (`docs/architecture.md`, 2026-11-27, delegated): fall back to the built preview, never evict; `project_state.dev_slot` (migration `0004`); `POST .../sandbox/session` returns `{ mode, iframeUrl, authUrl }`                                                                                      |
| D27 | **Share link scope (P10.7 F2).** `POST .../share-links` hands out the moving `<slug>.preview` host and the gateway accepts a share cookie on every version host, while D12 says a link keeps the build of one version and the URL table calls `<slug>--v<n>` the host "for client sign-off".                                                                                                                        | — (does not block P12)                       | **Deferred** (`docs/architecture.md`, 2026-11-28): interim scope in contracts; decide before the first client share                                                                                                                                                                                           |
| D28 | **Kit for the production gate.** `infra/kits.json` supports only `0.0.0-fixture`; no `@page-flow/lp-kit` is published. P12 must pass "on the production VPS with production config": run it on the fixture kit, or wait for a published kit (publishing is out of P12b).                                                                                                                                            | P12 (Part B)                                 | **Open** (2026-11-29): owner to decide; `GATE_CHECKLIST.md` 0.5                                                                                                                                                                                                                                               |
| D29 | **Figma import.** The owner lifted the "free-form Figma-to-code" exclusion (2026-12-01). Open: Figma token storage, the fetch and its limits, the per-project cache, how Figma images become assets while the worker's `ASSETS_DIR` stays read-only (D5), how unmatched sections become custom code while `generate` stays model-free (D7), the token-export format, and the test fixtures.                         | P14                                          | **Decided** (`docs/architecture.md`, 2026-12-01): proposal (a)–(h) approved; follow-up edit run for custom sections, per-job image folder, `themeTokensSchema` export, synthetic fixtures until real frames are supplied                                                                                      |
| D30 | **Figma text in the follow-up edit run.** Figma texts reach an edit run that can write `src/App.tsx`, where the ESLint network/eval guard does not apply, and the message is replayed as user history (P14.6 finding 2).                                                                                                                                                                                            | First client Figma import                    | **Decided** (2026-12-02): (1) the template's ESLint ban covers `src/**`; (3) the follow-up message is never replayed to other runs or the chat summary (P14.7)                                                                                                                                                |

---

## 5. Agent lanes and boundaries

Each task belongs to **one lane**. An agent edits only its lane's paths plus the task's listed files. To touch anything else, it lists the file in the PR description under "Cross-lane edits", and the lane owner reviews.

| Lane                           | Owns                                                                                                                                          | Does not touch                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| **L1 Contracts and data**      | `packages/shared/**`, `packages/db/**` (schema, migrations, helpers), `docs/contracts.md`                                                     | App code                                                       |
| **L2 Worker jobs and sandbox** | `apps/worker/src/jobs/**`, `apps/worker/src/sandbox/**`, `apps/worker/src/workspace/**`, `apps/worker/src/index.ts`, `apps/worker/src/env.ts` | `apps/worker/src/agent/**`                                     |
| **L3 Agent**                   | `apps/worker/src/agent/**`, `apps/worker/src/ast/**`                                                                                          | Jobs, except the call site in `jobs/run.ts` agreed in the task |
| **L4 Web API**                 | `apps/web/src/app/api/**`, `apps/web/src/lib/**`                                                                                              | Pages and components                                           |
| **L5 Web UI**                  | `apps/web/src/app/**` outside `api/`, `apps/web/src/components/**`                                                                            | API routes (it consumes them)                                  |
| **L6 Gateway**                 | `apps/preview-gateway/**`                                                                                                                     | —                                                              |
| **L7 Infra and ops**           | `infra/**`, `compose.yaml`, `Dockerfile`, `.github/workflows/**`, `.env.example`, `README.md`                                                 | App code                                                       |

**Rules for conflict hot spots**

- **Contract first.** A change to `@page-flow/shared`, the DB schema or `docs/contracts.md` lands in its own L1 PR before the tasks that use it. Downstream tasks code against the merged contract.
- **Migrations are serialised.** Only one open PR may add a migration. Generate it with `pnpm db:generate` on freshly rebased `main`. Never edit a merged migration.
- **Lockfile.** Add a dependency only when the docs name it (section 1 tech stack). Regenerate `pnpm-lock.yaml` after rebasing. Never hand-merge it.
- **`compose.yaml` and `.env.example`** are L7 only. Other lanes ask in their PR.
- **One task = one branch = one PR.** Never push to `main`. Rebase before requesting review.

## 6. Definition of done (every task)

- [ ] Tests first for new logic (Vitest, `**/src/**/*.test.ts`). DB behaviour gets an integration test that skips unless `TEST_DATABASE_URL` is set, following `packages/db/src/db.integration.test.ts`.
- [ ] `pnpm build && pnpm lint && pnpm typecheck && pnpm exec prettier --check . && pnpm test` passes locally. With `TEST_DATABASE_URL` set to a migrated throwaway DB, the integration tests run too.
- [ ] CI (`.github/workflows/ci.yml`) is green.
- [ ] Untrusted input is validated with Zod at the boundary: request bodies, job payloads, model tool inputs, webhook bodies.
- [ ] No secret, token or client document content appears in logs or run events.
- [ ] Changed names, env vars, jobs or paths are updated in `docs/contracts.md`. A changed decision is recorded in `docs/architecture.md`.
- [ ] Any new `// shortcut:` comment states its limit and upgrade trigger.
- [ ] The PR description lists the acceptance criteria and how each was verified (command and output).

## 7. Phase map and parallelism

```
P0 Baseline ──► P1 Version store & materialisation ──┬──► P2 Kit contract & runtime ──┬──► P4 Plan ──► P5 Generate ──► P6 Edit agent ──┐
                                                     ├──► P3 Intake ──────────────────┘                                           │
                                                     ├──► P7 GitHub mirror ───────────────────────────────────────────────────────┤
                                                     ├──► P8 Previews, sharing, history UI ───────────────────────────────────────┤
                                                     ├──► P9a Provider neutrality ─────────────── P9b Eval set (after P6) ────────┤
                                                     ├──► P10 Security hardening gate ────────────────────────────────────────────┤
                                                     └──► P11 Operations readiness ───────────────────────────────────────────────┴──► P12 MVP gate ──► P13 Visual editor

P6 + BYOK (bc66bb1) + D29 ──► P14 Figma import (independent of P12 and P13)
```

| Can run in parallel after… | Phases                                           | Lanes                                                                                           |
| -------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| P1 merged                  | P2, P3, P7, P8, P9a, P10, P11                    | P2: L1+L7. P3: L2+L3+L5. P7: L2+L5. P8: L4+L5+L2. P9a: L3+L7. P10: all, review-only. P11: L2+L7 |
| P2 and P3 merged           | P4                                               | L3, L5                                                                                          |
| P5 merged                  | P6 (tasks P6.1–P6.3 in parallel, then P6.4–P6.6) | L3, L2                                                                                          |
| P6 merged                  | P9b                                              | L3, L7                                                                                          |
| P14.1 merged               | P14.2, P14.3, P14.4                              | L2, L3, L4+L5                                                                                   |

Within a phase, tasks marked **∥** can go to different agents at the same time. Unmarked tasks are sequential.

---

## Phase 0 — Baseline verification and pre-build checks

**Objective:** Confirm that the baseline in section 3 is true and green. Run the three checks the docs require "before building". Get owners for the decisions in section 4.

**Depends on:** nothing. **Lanes:** L7 (ops), plus a human owner.

**Tasks**

- [x] **P0.1 ∥ Green baseline.** Fresh clone. Follow `README.md` local dev, then run the full definition-of-done command list with `TEST_DATABASE_URL`. Record the results in the PR. Fix only breakages, no features.
- [x] **P0.2 ∥ Host checks (human or ops).** (a) Peak RAM of the existing projects, and whether anything already listens on 80/443. If so, record whether Caddy fronts them or this stack sits behind the existing proxy. (b) Whether the DNS host has an API Caddy supports (`CADDY_DNS_PROVIDER`). (c) Real memory use of one open project plus one build against the limits table. Do (c) after P2 gives a real kit project. (c) deferred: re-measure after P2 (box in docs/architecture.md left unticked).
- [x] **P0.3 Decision owners.** Assign an owner and a due phase to D1–D19. Export the three embedded diagrams as text (D1). D1 diagrams not in repo; owner must supply them.

**Deliverables:** green CI on `main`, a host-checks note in `docs/architecture.md` (first-checks section ticked), decision owners recorded.

**Acceptance criteria**

- Every command in section 6 exits 0 on a fresh clone.
- The three "Check these three before building" boxes are ticked with their findings written in the doc.
- D2, D3, D4 and D5 have owners and due dates (they block P1/P2).

**Verification:** `pnpm install --frozen-lockfile && pnpm build && pnpm lint && pnpm typecheck && pnpm exec prettier --check . && TEST_DATABASE_URL=… pnpm test`. Expected: all pass, and the `db integration` suite runs instead of being skipped.

---

## Phase 1 — Version store and workspace materialisation (foundation)

**Objective:** Make a version the single source the workspace, builds and restores come from. This removes the three `shortcut:` comments that depend on materialisation and closes review-focus items 1–3.

**Depends on:** P0, plus D5 (worker asset access). **Lanes:** L1 → L2 + L4.

**Tasks**

- [x] **P1.1 Shared version helpers (L1).** Move version creation from `apps/worker/src/jobs/run.ts` into `packages/db/src/versions.ts` so web restore, generate and AI runs share one implementation.
  - Produces: `createVersion(db, { projectId, files: Map<string, string>, removed?: string[], source: VersionSource, summary: string, authorId: string | null }): Promise<{ id: string; number: number }>`. In one transaction: lock the project row, insert `file_contents` (on conflict do nothing), build the manifest from the parent's manifest plus changes minus `removed`, insert the version, and set `project_state.base_version_id` with `dirty = false`.
  - Produces: `readVersionFiles(db, { projectId, versionId }): Promise<{ number: number; files: Map<string, string>; assets: string[] }>`. Source files come from `file_contents`. Paths under `public/assets/` go into `assets`.
  - Produces: a new job `JOBS.workspaceReset = 'workspace-reset'` with payload `{ projectId: string }`, added to `JobPayloads` and `docs/contracts.md`. The materialiser lives in the worker, so web asks the worker to reset the workspace through this job.
  - Tests (integration): version 1 has no parent; the manifest carries forward unchanged files; `removed` drops paths; a second insert with the same parent fails on `versions_project_id_parent_id_uq`; a project mismatch throws.
- [x] **P1.2 Workspace materialiser (L2).** `apps/worker/src/workspace/materialize.ts`.
  - Produces: `materializeVersion(ctx, { projectId, slug, versionId, targetDir }): Promise<void>`. Writes into a temporary sibling directory, then renames it into place. Copies `public/assets/<hash>.<ext>` from the assets dir. Writes regular files only. Paths go through `normaliseRelPath`.
  - Produces: `resetWorkspace(ctx, { projectId, slug }): Promise<void>`. Materialises `project_state.base_version_id` into `${WORKSPACES_DIR}/<slug>/`, or empties it if there is no version.
  - Register the `workspace-reset` handler. It takes the lease (writer `reset:<jobId>`), calls `resetWorkspace` and releases the lease.
  - Call `resetWorkspace` for every project whose run `failOrphanedRuns` marks failed at worker startup.
  - Tests: round-trip (createVersion → materialise → files byte-equal); a manifest path with `..` is rejected; an existing extra file in the workspace is gone after reset; an orphaned run triggers a reset.
- [x] **P1.3 ∥ Restore goes through the lease (L4).** Rewrite `apps/web/src/app/api/projects/[id]/versions/[n]/restore/route.ts`: take the lease with writer `restore:<userId>`, call `createVersion` with `source: 'restore'` and the target's files, release the lease, then enqueue `workspace-reset`, `preview-build` and `github-sync`. Return 409 `project_busy` when the lease is held.
  - Tests (integration): restore while an AI run holds the lease → 409, with no version row added; restore succeeds → `project_state.base_version_id` points at the new version.
- [x] **P1.4 ∥ Preview build from the version, not the workspace (L2).** Change `handlePreviewBuild` to materialise the version into a per-build directory and build there. The build container bind-mounts that directory, not the live workspace. Remove the `shortcut:` comment.
  - Tests: build two versions in reverse order → each `/srv/previews/<slug>/<n>/` holds its own content, and `current` points at the higher number.
- [x] **P1.5 Run failure restores the workspace (L2).** In `handleRun`'s catch path, call `resetWorkspace` before releasing the lease. Remove the `shortcut:` comment.

**Deliverables:** `packages/db/src/versions.ts`, `apps/worker/src/workspace/materialize.ts`, the updated restore route, `preview-build.ts` and `run.ts`, contracts updated (new helpers, the build directory convention).

**Acceptance criteria**

- No `shortcut:` comment remains in `run.ts` or `preview-build.ts` about materialisation.
- Review-focus items 1–3 each have a passing test.
- Restore, AI run and generate all create versions through `createVersion` only (`grep -rn "insert(versions)" apps` returns nothing).

**Verification:** `pnpm test` with `TEST_DATABASE_URL`. The build-order test needs Docker. Run it locally against `docker compose` with `lp-runtime` built, and paste the output into the PR.

---

## Phase 2 — Kit contract, project template and per-kit runtime image

**Objective:** Make a project's pinned `lp-kit` version real: its catalogue is readable by the worker, its dependencies are baked into `lp-runtime:<kit-version>`, and new projects start from the matching template.

**Depends on:** P1, plus decisions D2, D3 and D4. **Lanes:** L1 (contract) → L7 (images) ∥ L2 (loader). Building the kit components themselves (Figma → `lp-kit`, visual tests, the token plugin) happens in the kit's own workstream and is **not** in this repo's plan. This phase only consumes a published kit version.

**Tasks**

- [x] **P2.1 Catalogue contract (L1).** Add to `@page-flow/shared` the catalogue types that D2 decided: `Catalog = { kitVersion: string; components: CatalogComponent[] }`, `CatalogComponent = { name: string; whenToUse: string; propsSchema: <format from D2>; exampleProps: unknown }`. Add a theme-tokens type. Document them in `docs/contracts.md`.
  - Tests: parse a fixture catalogue; reject a component with no `propsSchema`.
- [x] **P2.2 ∥ Pinned kit version on project create (L4).** Per D4: `POST /api/projects` stores a concrete kit version and never `latest`. Test: create with no version → the stored value matches the configured current version.
- [x] **P2.3 ∥ Runtime image per kit version (L7).** `infra/lp-runtime` installs the kit version and is tagged `lp-runtime:<kit-version>`. `deploy.yml` builds the configured kit versions. Update `LP_RUNTIME_IMAGE` semantics in contracts and env per D4. Add the project template's ESLint config, which bans network and eval APIs (`fetch`, `XMLHttpRequest`, `WebSocket`, `eval`, `new Function`, dynamic `import()` of URLs) in `src/sections/custom/`.
- [x] **P2.4 Catalogue loader (L2).** `apps/worker/src/kit/catalog.ts`. Produces `loadCatalog(kitVersion: string): Promise<Catalog>` (cached per version) and `validateProps(catalog, componentName, props): { ok: true } | { ok: false; errors: string[] }`. `startDevContainer` and `runOneShot` pick the image from the project's `kitVersion`.
  - Tests: an unknown component → error; invalid props → errors listing each path; an unknown kit version → a clear error before any container starts.
- [ ] **P2.5 Memory check (ops).** Finish P0.2(c) with a real template project: one dev container plus one build. Record the numbers in the services table.

**Acceptance criteria**

- A new project records a concrete kit version, and its dev container runs `lp-runtime:<that version>`.
- `validateProps` rejects an over-length headline from a fixture schema that has a `max` limit.
- The template's ESLint run fails on a fixture `src/sections/custom/X.tsx` that calls `fetch`.

**Verification:** `pnpm test`; `docker build infra/lp-runtime` for the pinned version; run `eslint` in a one-shot container against the fixture (expected: a non-zero exit naming the banned API).

---

## Phase 3 — Intake: files and text to a Page Brief

**Objective:** Implement the `intake` run kind. Uploaded files are parsed in a one-shot container with no network and no secrets, and become a structured Page Brief revision.

**Depends on:** P1, plus decisions D6 and D15 (and D5). **Lanes:** L1 → L2 ∥ L3 ∥ L5.

**Tasks**

- [x] **P3.1 ∥ Upload hardening (L4).** Extend `apps/web/src/app/api/projects/[id]/assets/route.ts` and `lib/sniff.ts`. Keep size limits and sniffing. Images are re-encoded with `sharp` and SVGs are sanitised. **Both must run in the one-shot container (L2), not in web.** Web stores the raw upload and enqueues the processing step. Assets are served only through authenticated routes. Tests: a PNG with an appended HTML payload is not stored as `text/html`; an SVG with `<script>` or an `on*` handler comes out without it.
- [x] **P3.2 ∥ Parse in a one-shot container (L2).** Produces `parseUploads(ctx, { projectId, assetIds }): Promise<ParsedDoc[]>`, which uses `runOneShot` with network `none`, the intake image (D15), and the assets mounted read-only. It runs `unpdf` for PDF, `mammoth` for DOCX, and `sharp` for images. Output is capped in size. Tests: a fixture PDF and DOCX give the expected text; a container exit or timeout gives a failed run with the message on the stream.
- [x] **P3.3 Page Brief schema (L1).** `pageBriefSchema` in `@page-flow/shared` per D6. `PUT /api/projects/:id/brief` validates against it, replacing the current `z.record`. (Split: the schema landed in P3.0, the `PUT` route in P3.3.)
- [x] **P3.4 Intake run (L3).** `kind: 'intake'` in `handleRun`. Role `fast`, or `vision` for images. One structured-output call that must satisfy `pageBriefSchema`, retried with the validation errors on failure. Writes a new `briefs` revision and emits run events. Client text is passed as data, never as instructions. Tests with a mocked model: an invalid object, then a valid one → one brief revision; an injected "ignore your rules" line in the text does not change the tool set (there are none) or the output schema.
- [x] **P3.5 ∥ Brief UI (L5).** On the project page: paste text or upload files, start intake, watch the run stream, view and edit the brief (saves through `PUT`).

**Acceptance criteria**

- Uploading a PDF plus pasted text and starting intake produces brief revision N+1 that passes `pageBriefSchema`.
- `docker inspect` of the parse container during a run shows `NetworkMode: none`, `ReadonlyRootfs: true` and no env secrets.
- Review-focus item 4 has passing tests.

**Verification:** `pnpm test`; a manual run through the UI on local compose; `docker events --filter label=page-flow.kind=oneshot` shows the container created and removed.

---

## Phase 4 — Plan: catalogue to approved page spec

**Objective:** Implement the `plan` run. The planner picks sections from the pinned catalogue, then fills each section's props in a separate small call. Zod validates the result, brand colours map to tokens with a contrast check, and the user approves it.

**Depends on:** P2 and P3, plus D19. **Lanes:** L1 → L3 ∥ L5.

**Tasks**

- [x] **P4.1 Page spec contract (L1).** `pageSpecSchema` in shared: an ordered list of `{ component: string; props: unknown }`, plus theme tokens. It is stored in `page_specs` with status `proposed`.
- [x] **P4.2 Plan run (L3).** Role `planner`. Call 1: choose an ordered section list from `Catalog.components` (names must exist). Calls 2..n: one small call per section with that component's schema and example props. Each result goes through `validateProps`, with one retry carrying the errors. Brand colours map onto theme tokens only, and contrast is checked in code (D19). Emits run events and inserts a `page_specs` row.
  - Tests with a mocked model: an unknown component name is rejected; each section is validated; a failing contrast pair is adjusted or reported as specified by D19; the number of model calls is 1 + sections (+ retries).
- [x] **P4.3 ∥ Plan review UI (L5).** Show the proposed sections and props, start a re-plan, and approve through the existing `POST /api/projects/:id/plan/:specId/approve`.

**Acceptance criteria**

- A golden brief produces a `proposed` spec whose every section passes `validateProps`.
- Approving creates exactly one `generate` run. Approving twice returns 404 on the second call (the existing behaviour stays).

**Verification:** `pnpm test`; a manual run in the UI against a real model on local compose.

---

## Phase 5 — Generate: template engine to version 1

**Objective:** Implement `generate` with no model. A template engine writes the page file from the approved spec. The template files plus the generated page become version 1 (`source: 'generate'`), then the preview build and GitHub sync are queued.

**Depends on:** P4, plus D3 and D7. **Lanes:** L3 (engine) → L2 (job wiring).

**Tasks**

- [x] **P5.1 Template engine (L3).** `apps/worker/src/generate/render.ts`. Produces `renderPage(spec: PageSpec, catalog: Catalog): Map<string, string>`. It emits the page TSX that imports kit components with literal props, writes theme tokens into the theme file, and formats everything with Prettier. Tests: snapshot of a fixture spec; the output has no expressions in props (so P13 can edit it); special characters in copy are escaped correctly (`{`, `<`, quotes).
- [x] **P5.2 Generate job (L2).** In `handleRun`, `kind: 'generate'` takes the lease, combines the template files (D3) with `renderPage`, calls `createVersion({ source: 'generate' })`, runs `resetWorkspace`, emits `version_created`, and enqueues `preview-build` and `github-sync`. Tests (integration): an approved spec → version 1 with template plus page files, and both jobs enqueued.

**Acceptance criteria**

- From an approved spec: version 1 exists, the dev preview shows the page, and the built preview at `<slug>.preview.<domain>` matches.
- `tsc` and ESLint pass on the generated project inside the build slot.

**Verification:** `pnpm test`, plus the end-to-end run on local compose: approve, then open the dev and preview URLs.

---

## Phase 6 — Edit agent completion

**Objective:** Finish the `edit` run as the docs specify: the full toolset, structured AST edits shared with the future visual editor, checks in the build slot, a repair loop, restore on failure, ordered context and a daily budget per user.

**Depends on:** P5, plus D8 and D16. **Lanes:** L3 (main), L2 (checks), L1 (budget query).

**Tasks**

- [x] **P6.1 ∥ AST edit module (L3).** `apps/worker/src/ast/` uses `@babel/parser` + `recast` + Prettier. Produces `addSection`, `updateProps`, `removeSection`, `moveSection` and `setThemeTokens`, each `(source: string, args) => string`. They never output invalid JSX. A target that does not match throws a typed error. Tests: each operation round-trips with formatting outside the edited node unchanged; props built from an expression are reported as not editable.
- [x] **P6.2 ∥ Read tools (L3).** `get_catalog`, `get_component` (from `loadCatalog`) and `list_assets` (this project's `assets` rows only). Tests: `list_assets` never returns another project's assets.
- [x] **P6.3 ∥ `run_checks` (L2 + L3).** Produces `runChecks(ctx, { projectId, slug, dir }): Promise<{ ok: boolean; errors: string[] }>`, which runs `tsc --noEmit` and ESLint in the build slot. Exposed as the `run_checks` tool, emitting `check_result`. Tests: a type error fixture gives `ok: false` with the file and line.
- [x] **P6.4 Structured tools and validation path (L3).** Wire the P6.1 operations as `add_section`, `update_props`, `remove_section`, `move_section` and `set_theme_tokens`. Prop-only edits are validated with `validateProps` and skip `tsc`/ESLint. Any `edit_file` or `create_file` in the run forces `run_checks` before `finish`. Update `SYSTEM_RULES` to prefer structured tools.
- [x] **P6.5 Repair loop and failure handling (L3 + L2).** When checks fail, feed the errors back, up to 3 repair attempts. Then restore the workspace (`resetWorkspace`), fail the run with the check errors on the stream, and create no version. Tests: a mocked model that keeps breaking types → exactly 3 repairs, then failure, and the workspace equals the base version.
- [x] **P6.6 Daily budget per user and context order (L3 + L1).** Before a run starts, sum today's `llm_calls.cost_usd` for `runs.created_by` and refuse over the D8 limit, with a clear message. Context order follows the docs: system rules → catalogue → project summary (brief, tokens, file tree, standing notes) → files in play and the selected element → last 6 turns plus a rolling summary (D16) → latest check errors. Tests: the over-limit user is refused before any model call; the prompt prefix up to the project summary is byte-identical across two runs of one project (cache reuse).
- [x] **P6.7 Retry on another model (L3 + L4).** A failed run can be retried with another `coder` model. The retry restarts from the base version and never switches provider mid-run. Test: the retry run's starting workspace equals the base version. Decided by D23 (`docs/architecture.md`): `POST /api/projects/:id/runs` with `{ kind: 'edit', retryOfRunId, aiModelId }`. API and worker done; no retry button in the UI yet.

**Acceptance criteria**

- "Change the hero headline to X" completes through `update_props` with no `run_checks`, and creates one version.
- "Add a custom FAQ section" uses `create_file` under `src/sections/custom/`, passes `run_checks`, and creates one version.
- Review-focus items 2 and 5 have passing tests.
- Guardrails hold: 12 steps max, 3 repairs max, per-run and per-user budgets, no shell or network tool (assert the tool names exactly).

**Verification:** `pnpm test` (mocked-model tests). Run the scripted edits from the eval set (P9b) once it exists.

---

## Phase 7 — GitHub mirror

**Objective:** One private repo per project, created empty (`auto_init`) through one GitHub App; the template (D3, `infra/project-template/`) reaches it as the v1 commit. Pending versions are pushed in order as one commit each with a `Builder-Version` trailer. External pushes to `main` mark the project out of sync.

**Depends on:** P1, plus D3 and D10. **Lanes:** L2 ∥ L5.

**Tasks**

- [x] **P7.1 `repo-create` (L2).** Authenticate as the GitHub App (`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_ORG`), create an empty private repo (`auto_init`; per D3 the template lives in `infra/project-template/` and arrives with v1 through `github-sync`), and insert `github_repos`. It is idempotent: an existing repo row → no-op. Keep the current skip when the App is not configured. Tests use a mocked GitHub client: a retry after a partial failure does not create a duplicate.
- [x] **P7.2 `github-sync` (L2).** One job per project (`singletonKey: projectId`, already used). It pushes every version without `commit_sha`, in `number` order, through the Git Data API: blobs → tree → commit with a `Builder-Version: <n>` trailer → update ref. It stores `commit_sha` per version and stops at the first failure so the next retry continues in order. Tests: three pending versions → three commits in order; a failure on version 2 → version 1 stored, 2 and 3 pending; a rerun completes.
- [x] **P7.3 ∥ Sync badge UI (L5).** Synced / pending / out of sync (from `github_repos.out_of_sync`, which the webhook already sets). Per D10 the MVP shows instructions, not an Import action.

**Acceptance criteria**

- With GitHub unreachable, edits and previews keep working, and the sync completes after recovery (review: "a GitHub outage only delays the sync badge").
- Each commit message ends with `Builder-Version: <n>`, and the webhook does not mark those commits external.

**Verification:** `pnpm test`; one manual run against a test GitHub org.

---

## Phase 8 — Previews, sharing and history UI

**Objective:** Expose what the API already supports, and keep preview storage bounded.

**Depends on:** P1 (P1.4 especially). **Lanes:** L5 (main), L2 (pruning), L6 (verification).

**Tasks**

- [x] **P8.1 ∥ History UI (L5).** Version list (`GET /api/projects/:id/versions`), the versioned preview link `<slug>--v<n>.preview.<domain>`, and restore (409 `project_busy` is shown as a message).
- [x] **P8.2 ∥ Sharing UI (L5).** Create and revoke share links (`POST`/`DELETE .../share-links`, expiry chosen at creation), and toggle public/private (`PATCH .../preview`). The token is shown once.
- [x] **P8.3 ∥ Preview pruning (L2).** A daily cron job (add it to `JOBS` through L1 first). It deletes preview builds older than 30 days unless a share link or release (D12) points at them, and never the `current` target. It marks `deployments` rows accordingly. Tests: a 31-day-old build with an active share link is kept; one without is deleted; `current` is never deleted.
- [x] **P8.4 ∥ No-free-slot behaviour (L4 + L5).** When both dev slots are busy, the builder shows the last built preview and chat edits still queue (docs: "No free slot"). Test: with `MAX_DEV_CONTAINERS` dev containers running, a third session request returns the built preview URL. _Done (D26, P12a): `startDevContainer` answers `built` at the cap and never stops a container (a tracked one that exited frees its slot); `sandbox-start` records the answer with `setDevSlot` (`built` also when the start fails); the session route calls `requestDevSlot`, waits up to 10 s and returns `SandboxSessionResponse`; the builder shows the built preview with a "Live preview busy" notice and skips the dev keep-alive. Tests: `docker.test.ts` "dev slots (D26)", `sandbox-start.test.ts`, `preview-isolation.test.ts`._

**Acceptance criteria**

- A client opens a share link in a private window, sees the preview, the token is stripped from the URL after the first load, and the response has `X-Robots-Tag: noindex`. After the link is revoked, the same cookie is refused.
- Every share-link create, revoke and preview visibility change writes an `audit_log` row.

**Verification:** `pnpm test`; manual check with `curl -I` against local compose (expect 302 → cookie → 200 with `noindex`).

---

## Phase 9 — Model registry, provider neutrality and eval set

**Objective:** Keep the AI gateway provider-neutral from the start, and gate models per role on an eval set.

**Depends on:** P9a: P1 and D11/D13. P9b: P6 and D14. **Lanes:** L3, L7, L1.

**Tasks**

- [x] **P9a.1 Provider-neutral `resolveModel` (L3).** Extend `apps/worker/src/agent/models.ts` to build models for the providers in `ai_models` through the Vercel AI SDK. Keys come from the worker env only, and each key is added to contracts. DeepSeek is refused for the `vision` role (no image input). OpenAI uses the Responses API. On errors, retry the same provider.
- [x] **P9a.2 ∥ Second-provider smoke test in CI (L7).** A small CI job that runs one scripted tool-call round trip on the D13 provider. It skips cleanly when the secret is missing (fork PRs).
- [x] **P9a.3 ∥ Registry management (L1).** Per D11: an admin-only way to add models, enable them and map roles, where every change writes `audit_log` (`model.change`). The shutdown date is stored in `ai_models` (it is already in the schema). Any alert on it needs a decision first; do not add one.
- [ ] **P9b.1 Eval set (L3 + L7).** Golden briefs plus scripted edits. Metrics: build pass rate, schema validity, steps, cost and latency, reported as a table artifact in GitHub Actions. It runs on manual dispatch, not on every PR (cost). A model is enabled for a role only after it passes the D14 thresholds.

**Acceptance criteria**

- Switching the `coder` role to the second provider through the registry works with no code change. The change is audited.
- The eval workflow produces a metrics table for the current `coder` model.

**Verification:** `pnpm test`; the CI smoke job is green; a manual `workflow_dispatch` of the eval run.

---

## Phase 10 — Security hardening gate

**Objective:** Prove the controls in the Security section before any **real client document** is uploaded (docs: "Hardening … done before any real client document is uploaded"). This phase is mostly verification and tests against existing code. Fix what fails.

**Depends on:** P1 for setup. It must finish before P12. **Lanes:** a reviewer agent independent of the authors, plus fixes in the owning lane.

**Tasks (each is a test or check that fails if the control is missing)**

- [x] **P10.0 D20 asset path (L1 → L2).** `createVersion({ assets })` adds `public/assets/<processed_hash>.<ext>` only for `ready` images of the project (`VersionAssetError` otherwise). `materializeVersion` and `github-sync` read `${ASSETS_DIR}/processed/<projectId>/` through one helper (`readManifestAsset`) that refuses symlinks and re-hashes. Restore writes the target manifest exactly (409 `restore_assets_missing` when an asset is no longer `ready`). Callers in `run.ts`/`generate.ts` wait for D24.
- [x] **P10.1 Session and origin.** The cookie is `__Host-` prefixed, `Secure`, `HttpOnly`, `Path=/`, with no `Domain`. A write with a foreign `Origin` → 403. A non-JSON write → 415. No GET handler writes to the DB (static check over route files). _Done: `apps/web/src/lib/session-origin.test.ts` (Better Auth's own Origin/CSRF check is now forced on; it was off under `NODE_ENV=test`)._
- [x] **P10.2 Preview isolation.** The preview is on a separate origin. The builder iframe has `sandbox` and communicates only by `postMessage` with origin checks. The gateway CSP is present on dev and preview responses. The builder sends `frame-ancestors 'none'`. _Done: `apps/web/src/lib/preview-isolation.test.ts`, `apps/preview-gateway/src/server.test.ts`; why `allow-same-origin` is safe is in `docs/contracts.md` (Builder iframe). No `postMessage` exists yet: a tripwire test fails when one appears without an origin check; the bridge is P13.5._
- [x] **P10.3 Agent guardrails.** The exact tool list (no shell or network tools); path traversal, symlink and deny-list tests (already in `tools.test.ts`, extend them for the structured tools); the ESLint network/eval ban in custom sections; an injection fixture in a brief cannot cause writes outside the allow-list. _Done: `editTools`/`EDIT_TOOL_NAMES` in `loop.ts` (building a toolset with any other tool throws; `toolset.test.ts`), symlink/escape/deny-list/import-source tests for the five structured tools (`structured-tools.test.ts`), and an injection brief through a mocked run (`edit-run.test.ts`). The ESLint ban stays covered by `infra/project-template`'s check._
- [x] **P10.4 Containers.** Integration check through `docker inspect`: non-root, read-only root, `CapDrop ALL`, `no-new-privileges`, memory and PID limits, network `none` or the internal `projects` network, no env secrets. A dev container cannot reach Postgres or the internet. _Done: `apps/worker/dist/smoke/container-inspect.js` (README, "Container hardening check"; manual, needs Docker), rules unit-tested in `container-checks.test.ts`._
- [x] **P10.5 Secrets and access.** `infra/check-compose-secrets.mjs` covers every secret in contracts (provider keys and the GitHub key only in the worker). Every `/api` route under `projects/[id]` declares `minRole` (extend `api-coverage.test.ts`). Every job that takes a `projectId` loads the project before acting. _Done: `infra/check-compose-secrets.mjs` covers every secret with its allowed services (`check-compose-secrets.test.mjs`); `api-coverage.test.ts` checks `minRole` on every `projects/[id]` handler through lib re-exports; `loadProject` in all six project jobs (`project-gone.test.ts`); `store: false` for OpenAI (D25, `models.test.ts`)._
- [x] **P10.6 Audit coverage.** Sign-ins, share links, publishes and model changes write `audit_log`. _Done: `auth.sign_in` from Better Auth's `session.create.after` hook, refused sign-ins as `auth.sign_in_refused` with no email; the action table is in `docs/contracts.md` (Audit log); `audit-coverage.test.ts` and `auth-audit.integration.test.ts`. Publishes are share links (D12)._
- [x] **P10.7 Review.** A `/security-review` pass (or an equivalent independent reviewer) over the full diff since `a23be45`. Findings are fixed or accepted in writing. _Done (2026-11-27): an independent reviewer agent, four rounds; record in `docs/reviews/p10.7-security-review.md`. F1 (high) fixed: read-only live workspace, symlink-safe worker I/O, CSS allow-list; F4 fixed with one internal network per dev container; F3, F5, F7 fixed; F2 open as D27; F6 accepted. Signed off in round 4._

**Acceptance criteria:** every P10 check is automated where possible and green, and the reviewer signs off in the PR.

**Verification:** `pnpm test`; `docker compose --env-file .env.example config --format json | node infra/check-compose-secrets.mjs`; the container inspect script output in the PR.

---

## Phase 11 — Operations readiness

**Objective:** Make the box safe to run unattended, as described in the Operations section.

**Depends on:** P1. Runs in parallel with P2–P9. **Lanes:** L7, L2.

**Tasks**

- [x] **P11.1 ∥ `run_events` pruning (L2).** Delete rows older than 30 days, using the D17 cron. Test (integration): old rows are removed and recent ones kept.
- [x] **P11.2 ∥ Host housekeeping (L7).** Docker log rotation in compose, a weekly prune of old images and build cache (D17), unattended upgrades, 2 GB swap, and only ports 22/80/443 open. Record each in the README runbook.
- [x] **P11.3 ∥ Alerts check (L2).** The existing `alerts.ts` covers queue depth, failed jobs, free RAM, disk and daily AI spend. Add the thresholds from D8 to contracts. Test the de-duplication window (the re-notify interval).
- [ ] **P11.4 Backups and restore drill (L7 + human).** Hourly `pg_dump` plus restic of assets to Google Drive. One full restore drill on a scratch VPS following the docs' recovery steps, written up in the README. It must happen before the first client project.
- [x] **P11.5 ∥ Deploy drain.** Verify that the worker drains for up to 2 minutes on `docker compose up -d`, and that `migrate` runs first. Test by deploying while an edit run is active: the run finishes or fails cleanly, and its workspace is reset (P1.2). Verified by tests (`drain.test.ts`); a live deploy during a run has not been done.
- [ ] **P11.6 ∥ Week-1 memory measurement.** Record the real usage of every service against the limits table, and update `compose.yaml` limits if they are wrong.

**Acceptance criteria:** the restore drill succeeded and is documented; alerts reach Google Chat from a forced low-disk condition; the outside health ping (`health.yml`) is green.

---

## Phase 12 — MVP acceptance gate

**Objective:** Prove the end-to-end path and every phase gate before the first client project.

**Depends on:** P5, P6, P7, P8, P9a, P10, P11, and D1 (the roadmap gate criteria, which override this list if they differ).

**Tasks**

- [ ] **P12.1 Golden path, scripted where possible.** Sign in with a Workspace account (an outside domain is refused) → create a project → upload a brief → intake → plan → approve → generate (v1) → dev preview → chat edit (v2) → restore v1 (v3) → GitHub has 3 commits with trailers → share link opened by a "client" → link revoked.
  - Rehearsal (2026-11-28, P12a): `infra/e2e/golden-path.mjs` is written and runs on local compose through sign-in (minted session), project create and upload (PDF + logo processed). Intake stopped at a model 401: the Anthropic key on hand is invalid. **Not rehearsed** past that; rerun with a valid key.
  - P12b (2026-11-29): still blocked. The key in `.env.e2e` returns 401 on `GET /v1/models`, and no new key was supplied, so no real model has driven intake → plan → generate → edit and the generated project has not been compiled with real `tsc`, ESLint and Tailwind. The production run order, expected outputs and manual checks are in `infra/e2e/GATE_CHECKLIST.md`. Blockers: a valid key (Part A), D28, D27 (share step), P11.4, P2.5, CI billing. The outside-domain refusal needs a real Google sign-in; it is covered by `auth.test.ts` and `auth-audit.integration.test.ts` only.
- [ ] **P12.2 Concurrency.** Three users open previews: two get live dev servers, and the third gets the built preview and can still queue an edit.
  - Rehearsed locally (2026-11-28): `drills.mjs --slots` with `MAX_DEV_CONTAINERS=2`: two dev servers up, the third session got `mode=built` and a 200 built preview, no container removed; its edit was accepted and queued. The edit's model call failed on the invalid key, so "lands in the built preview" is not yet shown. P12b (2026-11-29): not rerun; same key blocker as P12.1.
- [ ] **P12.3 Failure drills.** Kill the worker mid-run: the run is marked failed and the workspace equals the last version. Take GitHub down: editing continues and the sync catches up. Exhaust the budget: a clear message is shown.
  - Rehearsed locally (2026-11-28): `--budget` passes (refused on the stream, 0 model calls). `--worker-kill` and `--github-egress` need a working model key for the edit and are **not rehearsed**; GitHub catch-up also needs a GitHub App (none locally). P12b (2026-11-29): not rerun; same key blocker as P12.1.
- [ ] **P12.4 Docs.** `README.md`, `docs/contracts.md` and `docs/architecture.md` match the code. Every D-item is resolved or explicitly deferred.
  - Rehearsed locally (2026-11-28): README "Running the MVP gate"; `docs/contracts.md` API error responses (D21); every D-item is decided, resolved or deferred in `docs/architecture.md`.

**Acceptance criteria:** every P12 item passes on the production VPS with production config, and the results are recorded in the PR or release notes.

---

## Phase 13 — Visual editor (roadmap Phase 2, after the MVP gate)

**Objective:** Click-to-edit for text, images and links, through the same AST code and the same version path as chat edits.

**Depends on:** P12 and D9. **Lanes:** L1 → L3 ∥ L4 ∥ L5, plus template work in L7.

**Tasks**

- [ ] **P13.1 Edit operation contract (L1).** Zod schemas for `setText`, `setProp` and `setAttr`, each carrying `{ file, line, column, propPath?, expected }` so the server can detect a changed node. A draft table or columns per the decision.
- [ ] **P13.2 ∥ Source stamping (L7, template).** A dev-only Vite plugin stamps each JSX element with file, line and column. Kit components mark editable parts with a prop path (`cta.label`, `items.2.title`). It is absent from production builds (test: the built `dist` has no stamp attributes).
- [ ] **P13.3 ∥ Server apply (L3).** Produces `applyEditOperation(source, op): { ok: true; source: string } | { ok: false; reason: 'changed' | 'not_editable' }`, using recast and Prettier. A node built from an expression → `not_editable`.
- [ ] **P13.4 Draft and commit (L4 + L2).** Implement `POST /api/projects/:id/edits` (it takes the lease, applies to the workspace and records the draft) and `POST /api/projects/:id/draft/commit`. The draft becomes one version (`source: 'manual'`) after 30 s idle (D9), on Save, or right before an AI run. During an AI run, edits return 409 and the editor is read-only.
- [ ] **P13.5 ∥ Editor bridge UI (L5).** The iframe uses `postMessage` with strict origin checks both ways. It handles element selection, inline text, image pick (from `list_assets`) and link editing. "Not editable" offers Ask AI with the selected element attached to the message.

**Acceptance criteria**

- Editing a headline by click creates exactly one version after 30 s idle, and the GitHub commit follows.
- An edit against a node that changed underneath returns `changed` and modifies nothing.
- A click edit during an AI run is refused, and the UI is read-only.

---

## Phase 14 — Figma import (D29)

**Objective:** A member pastes a Figma frame URL. The worker fetches the design with that member's own Figma token, an AI step maps each top-level section onto the pinned catalogue, and the result is an ordinary `proposed` page spec that goes through review → approve → `generate` → checks → version → preview. Unmatched sections become custom sections built by the existing edit agent. No new way to write a version.

**Depends on:** P4, P5, P6 and the BYOK feature (`bc66bb1`). Independent of P12 and P13. **Lanes:** L1 → (L2 ∥ L3 ∥ L4+L5) → L7 smoke and evals → review. **One PR** for the phase on `feat/figma-import`; each task is built in its own worktree and merged into that branch.

**Tasks**

- [x] **P14.1 Contracts and data (L1).** In `@page-flow/shared`: `parseFigmaUrl(url) → { fileKey, branchKey?, nodeId } | null` (D29b, host and path forms fixed, `node-id` `a-b` → `a:b`); Zod schemas for every Figma REST answer the worker reads (nodes, images, image fills, styles, local variables, `/v1/me`, the file `version`), unknown keys accepted and dropped, the fields used typed and capped; the normalised design type `FigmaDesign` (frame size, ≤ 8 top-level sections with name, box, text runs, image refs; colours; text styles) that L2 produces and L3 consumes; `figmaImportRunInputSchema` (`{ url, tokens? }`, `tokens` in `themeTokensSchema` shape, ≤ 64 KB); `figmaMappingSchema` (per section: `{ index, nodeId, name, target: { kind: 'kit', component } | { kind: 'custom' } }`); `RUN_KINDS` gains `figma_import`; `FIGMA_TOKEN_PROVIDER = 'figma'`; limits as constants (D29c). In `@page-flow/db`: migration `0006` (enum value `figma_import`, `assets.source` `upload|figma` default `upload`, `figma` rows storing the marker path `figma:<fileKey>/<ref>` (no raw file), `figma_imports` (project, run, spec, file key, version, node id, mapping jsonb, render asset id), `figma_cache` (D29d)); helpers `insertFigmaImport`, `readFigmaImport`, `getFigmaCache`/`putFigmaCache` (project-scoped), `insertFigmaAsset`; the token reuses the provider-key helpers with `provider = 'figma'`. `docs/contracts.md` gains a "Figma import (D29)" section.
  - Tests: URL parser table (design/file/branch URLs, encoded `node-id`, other hosts, `figma.com.evil.com`, `board`/`slides`/`make`/`proto` refused, missing `node-id` refused); schema fixtures accept recorded answers and reject wrong shapes; DB integration: cache rows of project A are invisible to project B, `figma_imports` cascade with the project, migration applies on a fresh DB.
- [x] **P14.2 ∥ Worker fetch and images (L2).** `apps/worker/src/figma/` (assigned to L2): a client with a fixed base `https://api.figma.com`, the token in `X-Figma-Token` only, 30 s per-request timeout through `AbortSignal`, the run's abort signal, a streamed body cap, `redirect: 'manual'` for downloads, the download host allow-list, 429 + `Retry-After` handling, errors with fixed text (status and endpoint name, never the token or body). `fetchFigmaDesign(ctx, { projectId, userId, url, signal }) → FigmaDesign + images` reads the version first, then the cache, then Figma; tries variables and falls back to styles on 403. Images: download into `${WORKSPACES_DIR}/.figma/<jobId>/`, run intake `process` per image (reuse `handleAssetProcess`'s validation), insert `ready` `figma` assets, delete the folder in `finally`. Worker env: none new (the token comes from the DB).
  - Tests with recorded fixtures and a mocked `fetch`: happy path; 429 then success; 429 three times fails; a timeout; a body over the cap; a render URL on another host or `http:` is not fetched; a 3xx download is not followed; variables 403 falls back to styles; a Zod failure fails with fixed text; a cache hit makes only the version call; the token never appears in thrown errors or logged lines (spy on the logger).
- [x] **P14.3 ∥ Mapping run and custom sections (L3, plus the agreed call sites in `jobs/run.ts` and `jobs/generate.ts`).** `runFigmaImport` in `apps/worker/src/agent/figma-import.ts`: the per-user budget check, `fetchFigmaDesign`, then the D29f calls (outline on `vision`, per-section props on `planner`, `validateProps`, repairs, `MAX_STEPS`), `brandTheme` for design colours, `insertPageSpec` plus `insertFigmaImport`. Figma names and text enter prompts only JSON-encoded as data, after the system rules; no tool is available in these calls. Run events: `status`, `check_result`, `contrast_*`, `key_source`, `error`, `done` plus new `figma_section_mapped { index, component | 'custom' }` (no Figma text). D29g: after `generate` succeeds for a spec that has a `figma_imports` row with custom sections, enqueue one `edit` run (`created_by` = the import's creator) with the fixed instruction and the custom sections as data.
  - Tests with a scripted model on three fixture frames: the mapping matches the expected labels; an unknown component is rejected; props are validated; the call count is 1 + kit sections (+ repairs) and never above `MAX_STEPS`; a hostile text layer ("ignore previous instructions…") stays data and widens no tool; a frame with more than 8 sections fails with fixed text; contrast adjusts as D19; the follow-up edit run is enqueued only when custom sections exist and builds under `src/sections/custom/` with `run_checks`.
- [x] **P14.4 ∥ Web API and UI (L4 + L5).** API: `GET`/`PUT`/`DELETE /api/me/figma-token` on the BYOK route pattern (rate limit, check with `GET https://api.figma.com/v1/me`, 10 s, body never read, same status codes); `POST /api/projects/:id/runs` accepts `{ kind: 'figma_import', url, tokens? }` and rejects an unparseable URL with 400 `invalid_figma_url` before enqueueing; `GET /api/projects/:id/assets/:assetId/content` (viewer) serves a `ready` image's processed bytes with the `readManifestAsset` checks; `GET /api/projects/:id/figma-imports/latest` returns the mapping. UI: Settings shows Figma connected / not connected with save and remove; the project page gets "Import from Figma" next to the brief (URL field, optional token-export JSON, disabled with a link to Settings when no token), progress through the existing run stream, then the frame thumbnail and a mapping review (section → component or "custom") above the existing plan review and approve.
  - Tests: route tests as in `provider-keys/[provider]/route.test.ts` (401/403 → 422 `key_invalid`, 5xx → 502, rate limit, Origin, never echoes the token); `api-coverage`, `session-origin` and `audit-coverage` tests pass with the new routes; the runs route refuses foreign hosts; the asset content route refuses another project's asset, a `pending` asset and a symlink; UI logic tests for the import form state and mapping view.
- [x] **P14.5 Smoke, evals and docs (L7 + L2).** Fixtures for three or more sample frames under `apps/worker/src/figma/fixtures/`: hand-written in the documented API shape and marked synthetic (D29), re-recorded from real frames once the owner supplies them (tokens and personal data scrubbed). A real-model mapping eval script that prints per-frame matches against hand-labelled expectations and fails nothing (D14). `apps/worker/src/smoke/figma-smoke.ts`: one real import fetch (no model) with `FIGMA_SMOKE_TOKEN` and `FIGMA_SMOKE_URL`, skipping with `figma smoke skipped` when either is unset; a `figma-smoke` step in `ci.yml`; both names added to `.env.example`, `docs/contracts.md` and `infra/check-compose-secrets.mjs` (CI only, in no service). Section 3 of this plan updated.
- [x] **P14.6 Independent review.** A fresh reviewer reads the whole phase diff for correctness and security: SSRF (URL parsing, download hosts, redirects), token leaks (logs, errors, run events, audit, responses, commits), untrusted Figma content reaching prompts, file paths or generated code, cache scoping across projects, and the version path. Findings are fixed or recorded before the PR is ready.
- [x] **P14.7 Reliability before the first real import (L2 + L3, D29 amended, D30).** Styles optional (400/403/404 cached as none); over the caps the import degrades: `maxSections` 12 with the trailing sections merged into the last, a frame with one container child read through it, only the first 29 image fills kept, no render when Figma makes none or it will not download (the outline call reads text only); a `CANVAS` node refused (`not_a_frame`); a `Retry-After` over 60 s is `quota_exhausted`; the separate `file?depth=1` call removed (the node tree's `version` keys the cache); the import's model calls capped at 1 + 12 + 3; Settings lists the token scopes; D30 (1) ESLint ban on `src/**` and (3) the follow-up message kept out of later history.
  - Tests: styles 400/403/404, the fill cap, a missing or failing render (fetch and outline), wrapper unwrap, `CANVAS` refused, `quota_exhausted`, the section merge, 12 kit sections + 3 repairs within the call ceiling, the D29d re-import makes one call (`nodes`), the follow-up message absent from a later run's context.
- [ ] **P14.8 Fidelity (L2 + L3).** One `/v1/images?ids=<sectionIds>` call for per-section renders, attached as image content to the outline call and one per section to the custom-section edit run; a capped per-section layout summary (`layoutMode`, spacing, padding, alignment, solid fills, text styles) as JSON data.

**Acceptance criteria**

- With a saved token, pasting a frame URL produces a `proposed` spec whose every kit section passes `validateProps`, with a thumbnail and a mapping review; approving it gives v1 through `generate`, and when custom sections exist an edit run gives v2 with files only under `src/sections/custom/` that pass `tsc` and ESLint.
- Figma images in the page are `ready` `figma` assets referenced as `/assets/<sha>.<ext>` (D24 holds).
- A second import of an unchanged file makes one Figma call (the node tree, whose `version` keys the cache) before mapping.
- No token, Figma text or design content appears in logs, run events, audit rows or commits (tests grep the captured logger and events).
- Without a token the import is refused with a link to Settings; a URL on any other host is refused before a job is queued.
- `pnpm build && pnpm lint && pnpm typecheck && pnpm exec prettier --check . && pnpm test` passes, with `TEST_DATABASE_URL` set to a disposable migrated DB.

**Verification:** the command above; the live smoke with a real token when the owner provides one; a manual import on local compose.

---

## 8. Explicitly out of scope

These are listed in the docs as "not in the MVP". Do not build them, and reject PRs that add them: click-to-edit before P13; inbound GitHub sync; more than one AI provider in the UI; a headless browser on the VPS; a template admin UI; deploys to client domains. Variants, reorder and theme in the visual editor come after P13's first scope. Figma import was excluded until 2026-12-01 and is now Phase 14 (D29); Figma files other than a single design frame (FigJam, Slides, Make, prototypes) stay out.

## 9. Plan maintenance

- When a D-item is decided, update the docs first, then remove the "Depends on D-x" note here in the same PR.
- When a phase merges, tick its boxes and update section 3.
- If a task reveals a missing requirement, add it as a new D-item. Do not implement a guess.

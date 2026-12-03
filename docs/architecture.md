# AI Landing Page Builder: architecture for the 8 GB VPS

Nov 24, 2026 · @WebTeam

One Docker Compose stack on the existing VPS: Caddy, a Next.js web app, one worker, a small preview gateway and Postgres. On 8 GB shared with other projects it supports two live previews at a time and one build at a time; everything else waits in a queue.

## System architecture

&#91;embedded content: system architecture · 7 services on one VPS, 4 outside services\]

All traffic enters through Caddy. Web and worker share nothing but Postgres. Only the worker can reach Docker, and only web and worker call anything outside the VPS.

## Services and RAM budget

The limits add up to about 6.1 GB, which leaves about 1.9 GB for file cache and spikes. These are starting limits and my estimates; measure them in week 1.

| Service                                    | Job                                                        | Memory limit    |
| ------------------------------------------ | ---------------------------------------------------------- | --------------- |
| OS, Docker and the existing small projects | Already on the box                                         | 1.5 GB reserved |
| `caddy`                                    | TLS and routing for `app.`, `*.dev.` and `*.preview.`      | 100 MB          |
| `web`                                      | Next.js builder UI and REST API                            | 400 MB          |
| `worker`                                   | Agent runs, GitHub sync, container control, alerts         | 700 MB          |
| `preview-gateway`                          | Access checks, static previews, proxy to dev servers       | 150 MB          |
| `postgres`                                 | Data, job queue, run events, source files of every version | 1 GB            |
| `docker-proxy`                             | Docker API, reachable by the worker only                   | 50 MB           |
| Dev containers                             | Vite dev server only, one per open project, **2 at most**  | 2 × 512 MB      |
| Check and build slot                       | `tsc`, ESLint, build and prerender, **1 at a time**        | 1.2 GB          |

What the cap means for the team: two people get a live preview at once. A third sees the last built preview and can still send chat edits, which queue. If that hurts, the fix is a 16 GB plan, not a redesign.

## Technology stack

TypeScript end to end, every part open source and self-hosted. The only bills are the VPS and AI API usage.

| Layer               | Choice                                                                | Why                                                          |
| ------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------ |
| Language            | TypeScript (strict)                                                   | One language for UI, agent, AST tooling and generated code   |
| Web app             | Next.js (App Router), React, Tailwind, shadcn/ui                      | One deployable for UI and API                                |
| Worker              | Plain Node process in the same repo                                   | Long agent runs with no timeouts                             |
| Database            | Postgres with Drizzle                                                 | Relational data plus JSONB for briefs and manifests          |
| Queue and streaming | pg-boss; `LISTEN/NOTIFY` feeding SSE                                  | No Redis or broker to run                                    |
| Proxy and TLS       | Caddy, two wildcard certificates by DNS challenge                     | Short config; no certificate per project                     |
| Sandboxes           | Docker (runc) from our own `lp-runtime` image, through a socket proxy | Already on the box; same toolchain as the production build   |
| Auth                | Better Auth with Google Workspace sign-in, audience set to Internal   | Free; Google refuses outside accounts                        |
| AI access           | Vercel AI SDK plus a model registry                                   | One interface for Claude, OpenAI, Gemini and DeepSeek        |
| Code edits          | `@babel/parser` and `recast`, then Prettier                           | Edits keep formatting, so diffs stay small                   |
| File intake         | `unpdf`, `mammoth`, `sharp`, run inside a sandbox container           | Untrusted files never touch the worker                       |
| Generated sites     | React, TypeScript, Vite, Tailwind, `lp-kit`; static HTML by prerender | One stack means one prompt set, one editor bridge, one image |
| Build and deploy    | GitHub Actions builds images; loaded over SSH; `docker compose up`    | No registry, no builds on the VPS                            |
| Backups and alerts  | `pg_dump` and restic to Google Drive; worker cron to Google Chat      | Off-box at no new cost                                       |

## How it works

1. **Brief.** The user pastes text or uploads files. Files are parsed in a one-shot container with no network and no secrets, and become a structured Page Brief.
2. **Plan.** The AI picks sections from the `lp-kit` catalogue, then fills each section's props in a small call of its own. The user approves the plan.
3. **Generate.** A template engine, not a model, writes the page file from the approved plan.
4. **Preview and edit.** A hardened container runs Vite for the open project. Chat edits and click edits change the same files through the same AST code. One writer per project at a time.
5. **Check.** Prop-only edits are validated against the component schema. Free-form edits also run `tsc` and ESLint in the build slot.
6. **Version.** A passing change becomes one version in Postgres, then one GitHub commit and one static build served at `<slug>.preview.<domain>`.

**Decisions**

- **Kit first.** Each Figma section is coded once into `lp-kit`, and the kit ships its own catalogue per version. The AI composes and writes copy. A Figma import (D29) maps a client frame onto the catalogue first; only sections that match no kit component become custom code, under the same guard as any other custom section.
- **One output stack.** React, TypeScript, Vite and Tailwind, prerendered to static HTML.
- **Postgres owns versions; GitHub is an outbound mirror.** One sync job per project pushes pending versions in order. Developers work on branches.
- **Previews are folders on disk** behind wildcard certificates. Private by default; clients get revocable share links.
- **AI through the Vercel AI SDK and a model registry.** One model per role, Claude first. A failed run can be retried on another model; it never switches provider mid-run.
- **Plain Docker (runc) with hardening**, not gVisor: non-root, read-only root, no capabilities, no network, memory and process caps.

## Chat edit flow

&#91;embedded content: chat edit flow · 7 steps, 1 decision, 1 repair loop\]

If the checks still fail after three repairs, the workspace is restored to the last version and the user is told what failed. The GitHub commit and the preview build are separate retried jobs, so a GitHub outage only delays the sync badge. A click edit takes the same path from "Save version" onward.

## Figma-to-code pipeline

&#91;embedded content: Figma-to-code pipeline · two lanes joined by the catalogue\]

The catalogue is the hand-off: the top lane fills it slowly and carefully, and the bottom lane reads it on every project.

**Once per component**

- Designers follow fixed Figma conventions: auto layout, variables, component properties, and each section drawn at desktop and mobile.
- A developer turns a section into an `lp-kit` component with AI help, writes its prop schema in Zod (with limits such as maximum headline length) and reviews the result.
- Visual tests render every variant with long, short and missing content. They run in GitHub Actions, not on the VPS.
- Design tokens are exported by a small Figma plugin, because the Variables REST API is Enterprise-only. They compile to one theme file.
- Each kit release ships its catalogue: name, when to use the component, prop schema and example props.

**Once per project**

- The planner reads the catalogue of the project's pinned kit version. It picks the sections first, then fills each section's props in a separate small call.
- Zod validates every section. Brand colours map onto tokens only, and contrast is checked in code.
- After generation the TSX files are the source of truth. Chat edits, click edits and developers all work on the same files.

**Figma import (per project, D29)**

- Instead of a brief, a member can paste a Figma frame URL. The fetch runs in the worker only, with the member's own Figma token (Settings, encrypted like a BYOK key). It reads the node tree (whose version keys the cache), a rendered screenshot, image fills and styles; styles and the Variables REST API are optional (a refusal means none), and an optional token-plugin export can add colours. Over the caps it degrades rather than fails: at most 12 sections (the rest merge into the last), the first 29 image fills, and no render when Figma cannot make one. A page link stands for the largest frame on the page.
- An AI step matches each top-level section of the frame to a catalogue component and fills its props. The result is an ordinary `proposed` page spec that goes through review, approve and `generate`. Sections that match nothing become custom sections in `src/sections/custom/`, written and checked by the existing edit agent.
- Brand colours from the design map onto tokens with the D19 contrast checks. Images become processed assets on the D20 path. Every Figma response is validated with Zod; Figma text and names reach prompts only as JSON-encoded data.

## AI agent

One agent loop with a fixed toolset. Jobs differ only in prompt, tools and model role, so every run is a single trace.

| Run        | Trigger                                       | Model role                              | Output                                                  |
| ---------- | --------------------------------------------- | --------------------------------------- | ------------------------------------------------------- |
| `intake`   | Files or text added                           | `fast`, `vision` for images             | Page Brief                                              |
| `plan`     | User clicks Plan                              | `planner`                               | Section list, then props per section, awaiting approval |
| `generate` | Plan approved                                 | None; a template engine writes the code | First version                                           |
| `edit`     | Chat message, or Ask AI on a selected element | `coder`                                 | File changes, new version                               |

**Tools**

- Read: `read_file`, `get_catalog`, `get_component`, `list_assets`.
- Structured edits, preferred: `add_section`, `update_props`, `remove_section`, `move_section`, `set_theme_tokens`. They use the same AST code as the visual editor, so they cannot produce broken JSX.
- Free-form edits: `edit_file` with an exact, unique match; `create_file` only under `src/sections/custom/`, and only `.tsx`, `.ts` or `.css` files. CSS the agent writes cannot name JS for Tailwind to run (`@plugin`, `@config`, a non-stylesheet `@import`).
- Control: `run_checks`, `finish`.

**Guardrails, enforced in code:** no shell and no network tool; a path allow-list (no `package.json`, configs or CI files); 12 steps per run; 3 repair attempts; token, cost and time budgets per run; a daily budget per user.

**Context, most stable first so provider caching can reuse the prefix:** system rules; the catalogue of the project's pinned kit version; project summary (brief, theme tokens, file tree, standing notes); the files in play and the selected element; the last 6 turns plus a rolling summary; the latest check errors. There is no vector database; projects are tens of files.

**Providers**

- `ai_models` holds provider, model id, capabilities, prices and shutdown date. `model_roles` maps each role to one model.
- Claude is wired first. A second provider is smoke-tested in CI from the start so the gateway stays provider-neutral.
- OpenAI means its current coding model through the Responses API. DeepSeek serves text roles only; it has no image input.
- A model is enabled for a role only after it passes the eval set (golden briefs and scripted edits; build pass rate, schema validity, steps, cost, latency).
- On errors, retry the same provider. Switching provider restarts the run from the base version.
- Keys (BYOK): a run uses its creator's own key for the provider, saved under Settings → API keys, else the team's server key from the worker env, else it fails and says how to fix that. The run records which (`user` or `server`) as a `key_source` event, never the key.
- Every model call is logged in `llm_calls` with tokens, cost and latency.

## Live preview and visual editor

The preview is a real Vite dev server in a container; the visual editor maps a clicked element back to its place in the source and edits it through the AST.

**Live preview**

- Opening a project starts a container from `lp-runtime:<kit-version>` with every dependency baked in. The project's workspace folder is bind-mounted and the container runs Vite only.
- Web and worker write project files into the workspace; Vite hot-reloads the change.
- A container stops after 10 minutes idle. At the cap of 2 a new session gets no container: it falls back to the last built preview, and no running container is stopped (D26). Containers carry Docker labels, so a restarted worker can rebuild its view of them.
- `<slug>.dev.<domain>` goes from Caddy to the gateway, which checks a short-lived token, sets a host-only cookie and proxies HTTP and the hot-reload WebSocket.
- The iframe runs on a different origin from the builder and talks to it only by `postMessage` with origin checks. Desktop, tablet and mobile are iframe widths.
- No free slot: the builder shows the last built preview, and chat edits queue.

**One writer, one draft**

- A `project_state` row holds the base version, a dirty flag, the current writer and a lease. Web and worker both take it before writing.
- Click edits collect in a server-owned draft that becomes one version after 30 seconds idle, on Save, or right before an AI run.
- During an AI run the visual editor is read-only. After a crash the workspace is rebuilt from the last version.

**Visual editor (Phase 2)**

- A dev-only Vite plugin stamps each JSX element with its file, line and column. Kit components mark their editable parts with a prop path such as `cta.label` or `items.2.title`.
- A click sends an operation (`setText`, `setProp`, `setAttr`) to the server, which finds the node with `recast`, checks it has not changed, applies the edit and formats with Prettier.
- First scope: text, images and links. Variants, reorder and theme come after.
- Anything built from an expression is reported as not editable and offers Ask AI instead.

## Versions, GitHub sync and previews

A version is an immutable snapshot in Postgres. The GitHub commit and the preview build are side effects, run from the queue with retries, so neither can block editing.

**Versions**

- A version row holds its parent, a per-project number, its source (`generate`, `ai_run`, `manual`, `restore`), a manifest of path to file hash, a summary, the author and the commit SHA once synced.
- Source file contents live in Postgres, so a version is written in one transaction. Images live on disk and appear in the manifest as `public/assets/<hash>.<ext>`.
- History is linear. Restore creates a new version; nothing is rewritten.

**GitHub**

- One private repo per project, created empty by the `repo-create` job through one GitHub App; the template files (D3, `infra/project-template/`) reach it as the v1 commit.
- One sync job per project pushes pending versions in number order through the Git Data API, one commit per version, with a `Builder-Version` trailer.
- A push to `main` from anyone else sets the project to "out of sync"; the project page shows an "Out of sync" badge with written instructions for developers and has no Import action (D10). Developers work on branches.
- CI in project repos runs on pull requests and release tags only.

**Previews**

- The build slot produces `dist`; the worker copies regular files into `/srv/previews/<project>/<version>/` and swaps the `current` symlink. Rollback is the same swap.
- Previews are private by default. Team members pass through the builder's session; clients use a share link with an opaque, revocable, expiring token.
- A build with a share link or release tag is kept. Other builds are pruned after 30 days.

| URL                            | Points at                              |
| ------------------------------ | -------------------------------------- |
| `<slug>.preview.<domain>`      | Latest version                         |
| `<slug>--v42.preview.<domain>` | Version 42, fixed, for client sign-off |

## Security

The main threat is untrusted content (client documents, generated code) steering the agent or the preview. Controls live in code and infrastructure, never in prompts.

**Access.** Google Workspace sign-in only. Roles are `admin`, `member` and `viewer`. One helper checks project membership on every route and every job. Clients get share links, not accounts. Sign-ins, share links, publishes and model changes go to an audit log.

| Threat                                    | Control                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Generated code acts as the signed-in user | Preview on a separate origin in a sandboxed iframe; session cookie with the `__Host-` prefix; the API rejects any write whose `Origin` is not the app; JSON bodies only; no side effects on GET                                                                                                                                                                                          |
| Prompt injection from client material     | No shell and no network tool; path allow-list; ESLint bans network and eval APIs in all of `src/` (D30); a Content Security Policy set by the gateway; an engineer reviews non-kit code before a release                                                                                                                                                                                 |
| A project container attacks the host      | Non-root, read-only root, no capabilities, memory and process caps; an internal network of its own (only the gateway joins) with no internet, no route to Postgres and no other project; no secrets inside; the live workspace is mounted read-only and the worker never follows a symlink in it (P10.7)                                                                                 |
| Docker control is abused                  | The socket proxy sits on a network only the worker can reach; the worker is treated as root on the host; uploads are parsed in a one-shot container, not in the worker                                                                                                                                                                                                                   |
| Secrets leak                              | Server provider keys and the GitHub App key exist only in the worker's environment; the browser holds only its session cookie. A user's own provider key (BYOK) passes through web once, to be checked with the provider and encrypted with `PROVIDER_KEY_SECRET` (web and worker only); only the worker decrypts it, at the moment of use. Neither app logs, returns or prompts with it |
| Preview links leak                        | Private by default; opaque, revocable, expiring tokens; `noindex`; token stripped from the URL after first load                                                                                                                                                                                                                                                                          |
| Malicious uploads                         | Size limits, type sniffing, images re-encoded, SVGs sanitised, files served only through authenticated routes                                                                                                                                                                                                                                                                            |
| Runaway AI spend                          | Step limit, per-run and per-user budgets, daily spend alert                                                                                                                                                                                                                                                                                                                              |

## Data model

One Postgres database. JSONB is used where the shape belongs to the AI or to a schema we version ourselves.

| Table                                        | Holds                                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------------ |
| `projects`, `project_members`                | Project, slug, owner, pinned kit version, preview access; who can do what      |
| `project_state`                              | Base version, dirty flag, current writer and lease: the one lock for a project |
| `assets`                                     | Uploaded files and images, with hash and size                                  |
| `briefs`, `page_specs`                       | Page Brief revisions; proposed and approved plans                              |
| `messages`                                   | Chat history, with the selected element when there was one                     |
| `runs`, `llm_calls`, `run_events`            | One row per run; one per model call; the event stream (pruned after 30 days)   |
| `versions`, `file_contents`                  | Immutable snapshots with manifests; source files stored once by hash           |
| `github_repos`, `deployments`, `share_links` | Repo per project; preview builds; client links stored as token hashes          |
| `ai_models`, `model_roles`                   | Model registry and the model for each role                                     |
| `audit_log`                                  | Who did what                                                                   |
| `user_provider_keys`                         | Each user's own provider API keys, encrypted (BYOK); only the last 4 shown     |

User tables belong to Better Auth. The component catalogue is not in the database; it ships inside each `lp-kit` version.

**Constraints that enforce the design:** `UNIQUE (project_id, number)` and `UNIQUE (project_id, parent_id)` on `versions` keep history linear; a partial unique index allows one running run per project; every project table carries `project_id` and is read through scoped functions.

## API

REST route handlers under `/api`, validated with Zod, cookie session, project access checked on every route. The worker has no HTTP API; it meets the web process in Postgres.

| Method and path                                                  | Purpose                                                                                  |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `POST /api/projects`                                             | Create a project; the repo is created by a job                                           |
| `POST /api/projects/:id/assets`                                  | Upload files and images                                                                  |
| `GET` and `PUT /api/projects/:id/brief`                          | Read or edit the Page Brief                                                              |
| `POST /api/projects/:id/runs`                                    | Start intake, plan, generate or edit; returns a run id                                   |
| `GET /api/runs/:id/events`                                       | Stream run progress over SSE, resumable from `Last-Event-ID`                             |
| `POST /api/projects/:id/plan/:specId/approve`                    | Approve a plan and start generation                                                      |
| `POST /api/projects/:id/edits`                                   | Visual-editor operations on the draft                                                    |
| `POST /api/projects/:id/draft/commit`                            | Turn the draft into a version now                                                        |
| `GET /api/projects/:id/versions`, `POST .../versions/:n/restore` | History; restore as a new version                                                        |
| `POST /api/projects/:id/sandbox/session`                         | Start or resume the dev container; returns the iframe URL and token                      |
| `PATCH /api/projects/:id/preview`                                | Public or private                                                                        |
| `POST` and `DELETE /api/projects/:id/share-links`                | Create or revoke client links                                                            |
| `GET /api/preview-auth`                                          | Team-member token for a private preview; the host is checked against the user's projects |
| `POST /api/webhooks/github`                                      | Push events, signature verified                                                          |
| `GET`, `PUT` and `DELETE /api/me/provider-keys/:provider`        | The signed-in user's own provider key: masked view, check and save, remove               |

Run events on the stream: `status`, `text_delta`, `tool_call`, `tool_result`, `file_diff`, `check_result`, `version_created`, `key_source`, `error`, `done`.

## Operations

- **Networks.** `edge` (Caddy, web, gateway), `backend` (web, worker, gateway, Postgres), `docker` (worker and socket proxy only), and one internal network per dev container, `pf-dev-<slug>`, holding only that dev server and the gateway (no internet, no other project; P10.7). Postgres is never published on a host port.
- **Host.** Ports 22, 80 and 443 only; SSH keys only; unattended security updates; 2 GB of swap as a safety net.
- **Deploy.** On merge to `main`, GitHub Actions builds the images, copies them over SSH and runs `docker compose up -d`. A one-shot service runs migrations first. The worker drains for up to 2 minutes before restarting.
- **Backups.** Hourly `pg_dump` and restic snapshots of the asset folder to Google Drive. The `.env` and the restic key are also kept in the company password manager. One restore drill before the first client project, then monthly.
- **Alerts.** A worker cron checks queue depth, failed jobs, free RAM and disk, and daily AI spend, and posts to Google Chat. A scheduled GitHub Actions workflow pings a health URL from outside the VPS.
- **Disk.** Container logs rotate, old images and build cache are pruned weekly, and unpinned preview builds expire after 30 days.
- **Recovery.** The platform is one Compose file plus `.env`. On a fresh VPS: install Docker, restore the database and assets, `docker compose up`.

## Roadmap

&#91;embedded content: roadmap · 4 phases, 3 gates\]

Week numbers are my estimates for 2–3 engineers plus a part-time designer on the kit. Each gate must pass before the next phase starts. "Hardening" in Phase 1 means the cookie, origin and Content Security Policy rules in the Security section, done before any real client document is uploaded.

## Not in the MVP, and first checks

Left out of the MVP: click-to-edit (Phase 2); inbound GitHub sync; more than one AI provider in the UI; a headless browser on the VPS; a template admin UI; deploys to client domains.

Check these three before building:

- [x] How much RAM the existing projects use at peak, and whether one of them already listens on ports 80 and 443. If so, Caddy has to front them too, or this stack sits behind the proxy that is already there.
  - _Measured 2026-11-24, read-only._ The host has 4 vCPU, 7.75 GiB RAM and 4 GiB swap (not 2 GB). Over about 9 days of `sar` history, peak RAM in use (excluding cache) was 2.6 GiB and the lowest available memory was 4.2 GiB. At the check, 3.2 GiB was in use, 4.6 GiB available, swap nearly unused and memory pressure zero. The 1.5 GB reserved in the table above is too low: the existing projects peak at about 2.6 GiB.
  - What is running: another platform stack in Docker (Caddy, API, worker, gateway, Postgres, four Redis instances and up to five per-user sandbox containers capped at 1.5 GiB each, so its peak can grow), a separate database stack of five containers, and a host-level Caddy bound to a private address only.
  - **Ports 80 and 443 are taken** by the other stack's Docker Caddy (`caddy:2-alpine`, which has no DNS provider module). It uses on-demand TLS for its own wildcard and includes a `sites.d` folder for extra site blocks.
  - _Recommendation for the owner, not applied:_ this stack sits behind the existing Caddy. Either add Page Flow's hosts as site blocks in that Caddy, or have it forward `app.`, `*.dev.` and `*.preview.` to Page Flow's Caddy on an internal port with no 80 or 443 binding. Either way, Page Flow's `caddy` service in `compose.yaml` must not publish 80 or 443 on this host. Wildcard certificates then need either a Caddy build with the DNS module on whichever Caddy terminates TLS, or on-demand TLS as the existing stack uses.
- [x] Whether the DNS host has an API that Caddy supports, for the wildcard certificates.
  - The repo has no real `ROOT_DOMAIN` yet (`.env.example` uses `example.com`). The company domain and the existing stack's hosts use Cloudflare nameservers. Cloudflare is supported by the `caddy-dns/cloudflare` module, which matches the default `CADDY_DNS_PROVIDER=cloudflare` and the Zone:DNS:Edit token in `.env.example`. Confirm this once `ROOT_DOMAIN` is chosen.
- [ ] Real memory use of one open project plus one build, against the limits above.
  - **Re-measure after P2**, when a real kit project exists. Baseline only: dev containers and the build slot need 2 × 512 MB + 1.2 GB ≈ 2.2 GiB, and that fits in the 4.2 GiB minimum available. But all of Page Flow's limits together come to about 4.6 GiB, about 0.4 GiB more than the lowest available memory seen. At the worst observed point the full budget would only fit by using swap, unless the limits are cut or the plan is upgraded.

## Open decisions

Each decision is due before the earliest phase it blocks. No answer is recorded here until the owner decides.

| ID  | Gap                                                                                                | Owner                          | Due                                  | Status                                                                           |
| --- | -------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------ | -------------------------------------------------------------------------------- |
| D1  | Roadmap, chat edit flow and Figma pipeline diagrams are embedded images, text not in repo          | Project owner (BinaryBeast007) | Before P12                           | deferred (2026-11-27): the P12 list stands                                       |
| D2  | How `lp-kit` is distributed and consumed                                                           | Project owner (BinaryBeast007) | Before P2                            | decided                                                                          |
| D3  | Source of project template files                                                                   | Project owner (BinaryBeast007) | Before P2                            | decided                                                                          |
| D4  | `kitVersion` `latest` vs pinned; `LP_RUNTIME_IMAGE` tag                                            | Project owner (BinaryBeast007) | Before P2                            | decided                                                                          |
| D5  | Worker access to assets (`ASSETS_DIR`)                                                             | Project owner (BinaryBeast007) | Before P1                            | decided                                                                          |
| D6  | Page Brief shape                                                                                   | Project owner (BinaryBeast007) | Before P3                            | decided (2026-11-24, delegated)                                                  |
| D7  | Template engine for `generate`                                                                     | Project owner (BinaryBeast007) | Before P5                            | decided (2026-11-25)                                                             |
| D8  | Budget numbers                                                                                     | Project owner (BinaryBeast007) | Before P6                            | decided (delegated)                                                              |
| D9  | Draft idle commit timer owner                                                                      | Project owner (BinaryBeast007) | Before P13                           | deferred (2026-11-28): P13 is after the MVP gate                                 |
| D10 | Import button vs no inbound GitHub sync                                                            | Project owner (BinaryBeast007) | Before P7                            | decided (2026-11-25)                                                             |
| D11 | Member and model management                                                                        | Project owner (BinaryBeast007) | Before P9                            | decided (2026-11-25)                                                             |
| D12 | Release tags and publishes                                                                         | Project owner (BinaryBeast007) | Before P8                            | decided (2026-11-25)                                                             |
| D13 | Second provider for the CI smoke test                                                              | Project owner (BinaryBeast007) | Before P9                            | decided (2026-11-25)                                                             |
| D14 | Eval pass thresholds                                                                               | Project owner (BinaryBeast007) | Before P9                            | deferred (2026-11-28): P9b is out of this round                                  |
| D15 | Where intake parsers run                                                                           | Project owner (BinaryBeast007) | Before P3                            | decided (2026-11-24, delegated)                                                  |
| D16 | Rolling chat summary and standing notes storage                                                    | Project owner (BinaryBeast007) | Before P6                            | decided (delegated)                                                              |
| D17 | Pruning `run_events` and previews; Docker prune owner                                              | Project owner (BinaryBeast007) | Before P11                           | decided (2026-11-25)                                                             |
| D18 | Project deletion, rename and slug (out of MVP unless the owner adds it)                            | Project owner (BinaryBeast007) | Before P12 MVP gate                  | deferred (2026-11-28): not in the MVP                                            |
| D19 | Contrast threshold                                                                                 | Project owner (BinaryBeast007) | Before P4                            | decided (2026-11-25, delegated)                                                  |
| D20 | How uploaded assets enter a version manifest                                                       | Project owner (BinaryBeast007) | Before P3                            | decided (2026-11-24, delegated)                                                  |
| D21 | API error responses not documented                                                                 | Project owner (BinaryBeast007) | Before P12                           | resolved (2026-11-28): `docs/contracts.md` "API error responses"                 |
| D22 | Offline `pnpm build` hangs when `package.json` sets `packageManager`                               | Project owner (BinaryBeast007) | Before P2                            | decided (amended 2026-11-24)                                                     |
| D23 | P6.7 retry on another model: how the retry model is picked                                         | Project owner (BinaryBeast007) | Before P6.7                          | decided (2026-11-25)                                                             |
| D24 | Which assets go into a version (the callers of `createVersion({ assets })`)                        | Project owner (BinaryBeast007) | Before P12                           | decided (2026-11-27, delegated)                                                  |
| D25 | OpenAI Responses API `store` (data retention on OpenAI's side)                                     | Project owner (BinaryBeast007) | Before OpenAI is used                | decided (2026-11-27, delegated)                                                  |
| D26 | No free dev slot: evict or fall back, and how web learns it (P8.4)                                 | Project owner (BinaryBeast007) | Before P12                           | decided (2026-11-27, delegated)                                                  |
| D27 | Share link scope: one version or every version of the project (P10.7 F2)                           | Project owner (BinaryBeast007) | Before the first client share        | deferred (2026-11-28): interim scope in contracts; before the first client share |
| D28 | Kit the production MVP gate runs on: `0.0.0-fixture` or a published `lp-kit`                       | Project owner (BinaryBeast007) | Before P12 on the VPS                | open (2026-11-29)                                                                |
| D29 | Figma import: scope lifted; token storage, fetch, mapping, custom sections, images, cache          | Project owner (BinaryBeast007) | Before P14                           | decided (2026-12-01)                                                             |
| D30 | Figma text reaching the follow-up edit run, which can write `src/App.tsx` outside the ESLint guard | Project owner (BinaryBeast007) | Before the first client Figma import | decided (2026-12-02): options (1) and (3)                                        |

**D5 decided:** mount the assets volume read-only into the worker; the worker gets `ASSETS_DIR` too.

**D6 decided (2026-11-24, delegated by the owner):** the Page Brief is the Zod `pageBriefSchema` in `@page-flow/shared`, exported with `type PageBrief` and `PAGE_BRIEF_SCHEMA_VERSION = 1`. It is a strict object (unknown keys, also nested, are rejected). Required: `schemaVersion: 1` (literal), `businessName` (1–200 chars), `summary` (1–2000), `goal` (1–500; the one action the page must drive). Optional: `audience` (≤1000), `tone` (≤300), `primaryCta` (`label` 1–60, `href?` ≤2048 and only `http(s)://`, `mailto:`, `tel:` or `#anchor`), `brand` (`colors`: up to 8 `#rrggbb`, `fonts`: up to 4 strings ≤100, `logoAssetId?`: uuid). Arrays default to `[]`: `keyMessages` (≤500 each, max 12), `offerings` (`{ name ≤200, description ≤1000 }`, max 20), `proof` (`{ kind: testimonial|stat|logo|award|other, text ≤1000, attribution? ≤200 }`, max 20), `faqs` (`{ question ≤300, answer ≤2000 }`, max 20), `constraints` (≤500, max 20), `openQuestions` (≤500, max 20; gaps intake could not fill), `assetIds` (uuid, max 50). The stored `briefs.content` jsonb carries `schemaVersion`; a future version adds a new literal and an upgrade function and never changes v1.

**D15 decided (2026-11-24, delegated by the owner):** intake parsers run in a separate small image `page-flow-intake`, source in `infra/intake-image/` (Dockerfile, a small Node script, and its own `package.json` and lockfile pinning `unpdf`, `mammoth` and `sharp`). It is built locally with `docker build infra/intake-image` and in `deploy.yml`; there is no registry. The worker names it in `INTAKE_IMAGE` (required) and runs it only through `runOneShot`: network `none`, read-only root filesystem, non-root, no capabilities, no secrets in env, memory and PID caps, a timeout, assets mounted read-only, and a tmpfs or out directory as the only writable path. The script has two commands: `parse` (text extraction, P3.2) and `process` (image re-encode and SVG handling, P3.1). It prints JSON on stdout, which the worker caps at 1 MB. No SVG sanitiser library is named in these docs, so SVGs are rasterised to PNG by `sharp` (no script can survive) and the raw SVG is never served.

**D20 decided (2026-11-24, delegated by the owner):** uploads are stored raw under `ASSETS_DIR/raw/` and never served. The worker's `asset-process` job runs the intake image's `process` command in a one-shot container with the raw file bound read-only; its only writable mount is the host folder `processed/<projectId>/` under the assets host dir, where it writes `<sha256>.<ext>`. The worker keeps its own `ASSETS_DIR` mount read-only (D5 unchanged), reads the output read-only, recomputes the sha256 and sniffs the type, and marks the asset `failed` on a mismatch or a type that is not an allowed image type. An asset is `pending`, `ready` or `failed`; only `ready` assets are listed or served, always through authenticated routes. `assets.hash` stays the raw upload's sha256; the nullable `processed_hash` (with `processed_mime`) is set on `ready`, and served paths come from it and the DB, so a stray file is never served. A version manifest entry `public/assets/<processed_hash>.<ext>` refers to a `ready` asset of the same project, and its value is that same sha256 hex (the manifest is `{ path: sha256 hex }`). Materialisation copies the bytes from `ASSETS_DIR/processed/`. Implementing this in `createVersion` is Phase 5. PDF and DOCX uploads: the `asset-process` job marks them `ready` after a magic-byte sniff in the worker, with no container. Their `processed_hash` stays null, so they can be parsed but are never served or put in a manifest; only images can.

**D7 decided (2026-11-25, delegated by the owner):** the `generate` template engine is plain TypeScript in the worker (`apps/worker/src/generate/render.ts`), no template library. It emits TSX that imports kit components and passes only literal props: strings as `{JSON.stringify(value)}` JSX expression containers, numbers and booleans as literals, arrays and objects as JSON literals. No computed expressions, so the P13 AST editor can edit every prop, and `{`, `<` and quotes in copy cannot break out. Theme tokens go into the template's theme file the same way. All emitted files are formatted with Prettier (already in the stack). Rendering is deterministic: the same spec and catalogue always give the same bytes.

**D8 decided (2026-11-25, delegated by the owner):** keep the per-run limits already in the code: 12 steps, 400k tokens, $2 and 5 minutes. Add a $10 daily budget per user: the sum of `llm_calls.cost_usd` since 00:00 UTC across that user's runs (`runs.created_by`), checked before a run starts. Keep the $25 daily team alert. The numbers live in `docs/contracts.md`.

**D16 decided (2026-11-25, delegated by the owner):** two nullable columns on `projects`: `standing_notes text` (members can edit it) and `chat_summary text` (a rolling summary of turns older than the last 6). After each successful edit run, the `fast` model refreshes `chat_summary`; if that refresh fails, it is logged and the run does not fail.

**D7 amended (2026-11-25, delegated by the owner):** kit components are named exports of the package root, `import { Hero, Features } from "@page-flow/lp-kit"`, and the export name is the catalogue `name`. The theme file is `src/theme.css`, written by `generate`: a Tailwind v4 `@theme { --<group>-<token>: <value>; }` block built from the spec's `theme` values, so every token is both a CSS custom property and a Tailwind utility (`bg-primary`) the kit can use. The template's `src/index.css` does `@import "tailwindcss"`, imports `./theme.css` and adds an `@source` for the kit package so Tailwind scans the kit's classes; `src/main.tsx` imports `./index.css`. Group and token names must match `^[a-z][a-z0-9-]*$` (camelCase converted to kebab-case) and values must not contain `;`, `{`, `}`, `<`, `\`, `/*`, `*/`, newlines or an odd number of `"` or `'`, or `renderPage` throws, so spec values cannot inject CSS. Prettier becomes a runtime dependency of `@page-flow/worker` because the worker image keeps only prod dependencies.

**D19 decided (2026-11-25, delegated by the owner):** the threshold is the WCAG 2.x AA contrast ratio. Text tokens against their background need at least 4.5:1. Large text (≥ 24px, or ≥ 18.66px bold) and non-text UI (borders, focus rings, button fills against the page) need at least 3:1. The ratio is computed in plain TypeScript with the WCAG relative-luminance formula; no new dependency. On failure the plan run adjusts instead of failing: it keeps the brand colour's hue and saturation and steps its HSL lightness (toward dark or light, whichever reaches the threshold in fewer steps) until the pair passes, and emits the run event `contrast_adjusted` `{ token, original, adjusted, ratioBefore, ratioAfter }`. The original brand colour is kept in the spec theme for the review UI. If no lightness passes, the kit's default token for that slot is used and `contrast_fallback` is emitted. The plan run never fails on contrast.

**D2 decided (2026-11-24):** `lp-kit` is the npm package `@page-flow/lp-kit`, pinned to exact versions (no ranges), published by the kit workstream to GitHub Packages. CI and deploy authenticate with an `NPM_TOKEN` BuildKit secret only, never in image layers or runtime env. Each version ships `catalog.json` (`{ kitVersion, components: [{ name, whenToUse, propsSchema, exampleProps }] }`, where `propsSchema` is JSON Schema draft 2020-12 generated from the kit's Zod schemas with `z.toJSONSchema`) and `tokens.json` (theme tokens). The worker never imports kit code: its image extracts `catalog.json` and `tokens.json` of every supported version into `${KITS_DIR}/<kitVersion>/`, and it validates props by converting `propsSchema` with Zod 4's `z.fromJSONSchema` (no new dependency). `infra/kits.json` lists the versions (`{ "current": "<semver>", "supported": ["<semver>", ...] }`); `deploy.yml` builds `lp-runtime:<v>` for each supported version with that kit preinstalled.

**D3 decided (2026-11-24):** the project template lives in this repo at `infra/project-template/` (L7), not in a GitHub template repo and not in the kit package, so `generate` never depends on GitHub and the ESLint guard is reviewed here. It is copied into the worker image; `generate` writes it into v1 with the project's exact `@page-flow/lp-kit` version set in `package.json`. It holds `index.html`, `src/main.tsx`, `vite.config.ts` (with `server.fs.allow`), `tsconfig.json` and an ESLint flat config that bans `fetch`, `XMLHttpRequest`, `WebSocket`, `eval`, `new Function` and dynamic `import()` of URLs in `src/sections/custom/`.

**D4 decided (2026-11-24):** web env `LP_KIT_VERSION` (exact semver, required, must equal `current` in `infra/kits.json`) is stored in `projects.kit_version` on create. `latest` is never stored; the column becomes NOT NULL with no default. `LP_RUNTIME_IMAGE` becomes the image repository without a tag (default `lp-runtime`; a value with a tag is rejected at startup), and the worker runs `${LP_RUNTIME_IMAGE}:${project.kitVersion}`. Before any container starts, the worker rejects a kit version that is not valid semver or not in `${KITS_DIR}` with a clear error. Existing dev rows holding `latest` are not backfilled; they get that error.

**D22 decided (2026-11-24):** the template `package.json` has no `packageManager` field, and the `lp-runtime` image sets `PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false` (pnpm `verify-deps-before-run=false`) as an image env var, since project containers run with `HOME=/tmp` and would not see a per-user config. Amended 2026-11-24 (P2.3): pnpm 12.18.0 rejects the originally chosen package-manager-version setting in every config source, and the remaining offline hang came from pnpm verifying the project's dependencies (the kit) before `pnpm build`; they live in `/node_modules`, not the project.

**D10 decided (2026-11-25):** the MVP shows an "Out of sync" badge (from `github_repos.out_of_sync`) with written instructions for developers. There is no Import action.

**D11 decided (2026-11-25):** admin-only CLI scripts in `packages/db` add, enable and disable models, map roles, and add or remove project members. Every change writes `audit_log` (`model.change`, `member.change`). There is no admin UI.

**D12 decided (2026-11-25):** a preview build is kept while a share link that is neither revoked nor expired points at its version (`share_links.version_id`). There are no release tags in the MVP.

**D13 decided (2026-11-25):** the second provider is OpenAI through `@ai-sdk/openai` and the Responses API. Its key is `OPENAI_API_KEY`, in the worker env only. In CI it is a GitHub Actions secret; the smoke job skips cleanly when the secret is missing.

**D17 decided (2026-11-25):** one daily worker cron job, `prune` (`JOBS.prune`), deletes `run_events` and preview builds older than 30 days; the D12 rules apply to builds. A weekly host cron, next to the backup cron, prunes old Docker images and build cache.

**D23 decided (2026-11-25, P6.7):** `model_roles` stays one primary model per role. A retry is `POST /api/projects/:id/runs` with `{ kind: 'edit', retryOfRunId, aiModelId }`. It is allowed only when the retried run failed and is the project's latest run, and `aiModelId` is an enabled model that is not the failed run's model. The retry reuses the original user message and starts from the base version (restore-on-failure guarantees it). The run's model is fixed at run start (`runs.ai_model_id`) and never changes during the run.

**D25 applied (2026-11-26, P10.5, owner to confirm):** every OpenAI Responses API call sends `store: false`, so OpenAI does not keep the request (client briefs, code, chat) for later retrieval. It is set once in `buildModel` (`apps/worker/src/agent/models.ts`) with the AI SDK's `defaultSettingsMiddleware`, so no call site can forget it, and a caller's own `providerOptions.openai` keeps it. Trade-off: with `store: false` the SDK cannot refer back to stored reasoning items, so reasoning is not carried between the steps of one run. If that hurts quality on a reasoning model, add `include: ['reasoning.encrypted_content']` for that model only (non-reasoning models reject it). The `provider-smoke` CI job exercises the setting once its secret and model variable are configured.

**D24 decided (2026-11-27, delegated by the owner):** a `generate` or `edit` version carries exactly the images its source files reference. When the version is written, `createVersion` scans every source file of the new manifest (the parent's sources, minus `removed`, plus the run's files) for `/assets/<64-hex sha256>.<ext>` strings with `<ext>` from `PROCESSED_IMAGE_EXT`. Each must name a `ready` image of the project whose `processed_mime` has that extension; the manifest's `public/assets/` entries become exactly that set, so an image no source references any more is dropped. Anything else (an unknown or foreign hash, a wrong extension, a non-image asset) throws `VersionAssetError`, the run fails with the fixed text "The page references an image that is not a ready upload of this project. Use a path from list_assets.", nothing is written and the workspace is reset to the base version. Restore keeps passing the target's assets explicitly.

**D25 decided (2026-11-27, delegated by the owner):** confirmed as applied in P10.5: `store: false` on every OpenAI Responses API call.

**D26 decided (2026-11-27, delegated by the owner):** at `MAX_DEV_CONTAINERS` a new dev session falls back to the last built preview; the worker never stops a running dev container to make room (the 10-minute idle reaper frees slots). `sandbox-start` writes the outcome to `project_state.dev_slot` (`pending` | `dev` | `built`, migration `0004`). `POST /api/projects/:id/sandbox/session` marks the slot `pending`, enqueues `sandbox-start`, waits up to 10 seconds for the worker's answer and returns `{ mode: 'dev' | 'built', iframeUrl, authUrl }`; `built` points at `<slug>.preview.<root>`, and a timeout also answers `built`. The builder shows the built preview with a "live preview busy" notice; chat edits do not depend on a dev container and still queue.

**D1 deferred (2026-11-27, by the owner):** the roadmap diagrams are still not in the repo. Until they are, the P12 list in `IMPLEMENTATION_PLAN.md` is the MVP gate.

**D29 decided (2026-12-01, the owner approved the proposal below as written):** "Free-form Figma-to-code" is no longer excluded. A member imports a Figma frame and gets a normal page spec, built as Phase 14 in `IMPLEMENTATION_PLAN.md`. Proposed:

- (a) **Token.** Each user saves one Figma personal access token. It reuses the BYOK path: the `user_provider_keys` table with `provider = 'figma'` (no migration for it), the same AES-256-GCM encryption under `PROVIDER_KEY_SECRET` with the AAD binding, the same masked `{ provider, last4, updatedAt }` view, rate limit and audit actions. `figma` is not in `AI_PROVIDERS`, so no model can resolve it. Routes `GET`/`PUT`/`DELETE /api/me/figma-token`; settings show connected or not.
- (b) **Run.** New run kind `figma_import` (enum value in a migration) with input `{ url, tokens? }`. `parseFigmaUrl` in `@page-flow/shared` accepts only `https://www.figma.com/design|file/<fileKey>[/branch/<branchKey>]/<name>?node-id=<a-b>` (a branch URL reads the branch key) and refuses anything else, so no user-supplied host is ever fetched. The run creator's token is decrypted in the worker at the moment of use; a run without one fails with a message pointing at Settings.
- (c) **Fetch, worker only.** `https://api.figma.com` only, token in `X-Figma-Token`, never in a URL, log or event. Calls: the node tree (`GET /v1/files/:key/nodes?ids=`), a PNG render of the frame (`GET /v1/images/:key`), image fills (`GET /v1/files/:key/images`), styles (`GET /v1/files/:key/styles`) and local variables (`GET /v1/files/:key/variables/local`, where a 403 means "not Enterprise" and falls back to styles plus the token export). Render and fill URLs are downloaded only when `https`, on a host allow-list pinned in `docs/contracts.md` from the recorded fixtures, without following redirects and without the token. Every JSON answer is parsed with Zod. Caps: 30 s per request, 3 minutes per import, a 20 MB JSON body, 30 images of at most 20 MB each, 8 top-level sections (`MAX_SECTIONS`). A 429 waits `Retry-After` (at most 60 s, 3 times), then the run fails with fixed text.
- (d) **Cache.** A `figma_cache` table keyed by `(project_id, file_key, version, node_id, kind)` holds the validated JSON answers. Every import first makes one cheap call with the creator's own token to read the file's current `version`, so access is re-checked and a stale version is never used; the cache is scoped to the project and pruned by `prune` after 30 days.
- (e) **Images.** The worker's `ASSETS_DIR` stays read-only (D5). Downloaded bytes go to a per-job folder `${WORKSPACES_DIR}/.figma/<jobId>/` (never mounted into a project container) and are processed by the intake image's `process` command exactly as an upload (D20), then become `ready` assets with `source = 'figma'` and no raw file kept. The frame render is one of them and is the thumbnail. A new authenticated route serves a `ready` image's processed bytes so the UI can show it.
- (f) **Map.** Role `vision`: one outline call with the render and a compact outline of the frame's top-level children (names, sizes, text) as JSON data, answering each section with a catalogue component or `custom`. Then, as in the plan run, one `planner` call per kit section with that section's text and the component's `propsSchema`, `validateProps`, one repair each and `MAX_REPAIRS = 3`. Design colours (styles, variables or the token export) go through `brandTheme` (D19). The run inserts a `proposed` page spec (v1 unchanged, `brief_id` set to the latest brief if there is one) and a `figma_imports` row with the per-section mapping for review.
- (g) **Custom sections.** Page spec v1 holds kit components only, and `generate` stays model-free (D7). So after `generate` writes v1 from the kit sections, the worker starts one `edit` run, created by the importing user, that builds the unmatched sections: a fixed instruction plus each section's outline and render as data, `create_file` under `src/sections/custom/`, insertion at the recorded position, `run_checks` and the usual repairs, budgets and ESLint guard. That gives v2; a failure leaves v1 and says which sections are missing.
- (h) **Tests.** Figma is mocked with recorded fixtures; three or more sample frames get scripted-model mapping tests in CI and a real-model mapping eval that reports only (no threshold until D14). One live smoke test runs with `FIGMA_SMOKE_TOKEN` and `FIGMA_SMOKE_URL` and skips when either is unset.

Owner answers recorded with D29 (2026-12-01): (g) custom sections are built by the follow-up `edit` run, not by a spec v2; (e) images use the per-job folder under `${WORKSPACES_DIR}/.figma/` and the `process` container, and the worker's `ASSETS_DIR` stays read-only (D5 unchanged); the token-plugin export is taken to be `themeTokensSchema` JSON (the shape of the kit's `tokens.json`), pasted in the import form; Figma fixtures start as hand-written answers in the documented API shape, marked synthetic, and are re-recorded from real frames once the owner supplies a token and sample frames; web checks a saved token with one `GET /v1/me`, like a BYOK key, while every design fetch stays in the worker; the mapping eval reports only until D14 sets thresholds.

D29 amended (2026-12-03, source-of-truth templates): a page (`CANVAS`) link resolves to the largest frame on the page (inside `SECTION`s too) instead of being refused; a child holding half the page's height and two or more containers (a `main` wrapper) is read through, and each section keeps the space above it; the outline maps a section to a kit component only when the component shows everything in it, and an all-custom frame is accepted (the page spec may have no section); every section is translated from its node tree (auto layout, sizes, spacing, fills, borders, radii, shadows, type, rotation, vector icons from `geometry=paths`) into a TSX module by `apps/worker/src/figma/codegen.ts`, stored as `code` on its custom section and written by `generate`; the D29g follow-up edit run builds only custom sections without code. Fonts come from `@fontsource-variable/*` packages in `lp-runtime` (`RUNTIME_FONTS`), as the preview CSP allows no font host.

D29 amended (2026-12-02, P14.7, before any real Figma run; details in `docs/contracts.md`): (c) styles are optional like variables (400/403/404 is "none"); a 429 whose `Retry-After` is over 60 s fails as `quota_exhausted` (a View/Collab seat's monthly quota) instead of `rate_limited`; 12 top-level sections, the rest merged into the last; a frame with a single wrapper child is read through it; past 30 images the later fills are dropped; a render Figma cannot make or that will not download leaves the import without one (the outline call reads text only); a page (`CANVAS`) link is refused. (d) The separate version call is gone: the node tree is fetched first on every import (never cached) and its `version` keys the cache, so a re-import of an unchanged file still makes exactly one Figma call.

**D30 decided (2026-12-02; raised 2026-12-01 by the P14.6 review):** the D29g follow-up `edit` run gets the custom sections' texts from the Figma file as JSON data. Whoever wrote the Figma file may be outside the project. That rule ("data, not instructions") is enforced only in the prompt. The edit agent can still `edit_file` any allowed path, including `src/App.tsx`, where the ESLint ban on network and eval APIs (D3) does not apply, so a hostile text layer that the model obeys could add a `fetch` beacon to the page. The message is also stored as a `user` message and replayed in later edit runs' history. Brief content already reaches edit runs the same way, so this widens an accepted risk rather than creating a new one (preview CSP and container isolation still apply; an engineer reviews non-kit code before a release). Options: (1) extend the template's ESLint network/eval ban from `src/sections/custom/**` to all of `src/**` (generated code never needs these APIs; projects generated earlier keep their config until regenerated); (2) in the follow-up run only, restrict `edit_file` to `src/sections/custom/**` plus an insert-only edit of `src/App.tsx`; (3) store the follow-up message so it is not replayed as user history. Suggested: (1) and (3) together. **Decided: (1) and (3).** The template's ban now covers `src/**`; the follow-up's message is still stored on its run, and every history read (edit context and chat summary) skips it for any other run (it starts with the fixed `CUSTOM_RUN_MARKER`, so a retry, which copies it, still gets it as its request). (2) is not done: with (1) the guard holds on `src/App.tsx` too.

The three diagrams in D1 (chat edit flow, Figma-to-code pipeline, roadmap) appear above only as placeholders; their source images are not in the repo, so they cannot be exported as text until the owner supplies them.

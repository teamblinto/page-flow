# page-flow

Internal AI landing page builder. The team pastes a brief or uploads files, an AI agent plans and edits a React + Vite + Tailwind site built from our `lp-kit` components, people preview it live, and every version is stored in Postgres and mirrored to GitHub. It runs as one Docker Compose stack on a single 8 GB VPS. Read [docs/architecture.md](docs/architecture.md) for the design and [docs/contracts.md](docs/contracts.md) for names, env vars and ports.

## Prerequisites

- Node 24 (`.nvmrc`) and pnpm 12 (`corepack enable`; the version comes from `packageManager`)
- Docker with Compose v2

## Local development

```sh
cp .env.example .env            # set DATABASE_URL host to localhost, fill the secrets
docker run -d --name pf-postgres -p 5432:5432 \
  -e POSTGRES_USER=pageflow -e POSTGRES_DB=pageflow -e POSTGRES_PASSWORD=change-me postgres:18-alpine
pnpm install
pnpm build                       # packages build to dist/
pnpm db:migrate
pnpm dev
```

`compose.yaml` never publishes Postgres on a host port, which is why local dev uses `docker run` instead. Checks: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm format`.

## Deploy

On push to `main`, `.github/workflows/deploy.yml` builds the images (`web`, `worker`, `preview-gateway`, `migrate`, `caddy`, and `lp-runtime:<v>` for every supported kit version in `infra/kits.json`), copies them to the VPS over SSH, runs `docker compose run --rm migrate`, then `docker compose up -d`. Nothing is built on the VPS and there is no registry. Kit versions other than the fixture are read from GitHub Packages with the `NPM_TOKEN` Actions secret, passed only as a BuildKit secret. The VPS needs `/srv/page-flow/.env` and the host folders from `.env.example`, owned by uid 1000. Backups: `infra/backup/backup.sh` from an hourly host cron (restic to Google Drive through rclone). `.github/workflows/health.yml` pings `vars.HEALTH_URL` every 10 minutes.

## Admin CLI

Models, role mappings and project members are managed only from the command line (D11). Every change writes an `audit_log` row (`model.change` or `member.change`, `actor_id = 'cli'`, the actor's name in `data.actor`).

```sh
DATABASE_URL=... pnpm --filter @page-flow/db admin model:add --provider openai --model gpt-5 --input-price 1.25 --output-price 10
DATABASE_URL=... pnpm --filter @page-flow/db admin model:enable --provider openai --model gpt-5
DATABASE_URL=... pnpm --filter @page-flow/db admin role:map --role coder --provider openai --model gpt-5
# On the VPS:
docker compose run --rm migrate node packages/db/dist/cli/admin.js member:add --project acme --email a@acme.com --role admin --actor you@company.com
```

Run with no arguments for the full usage. New models start disabled. Refused: a provider the worker cannot build, mapping a role to a disabled model, disabling a model a role still maps to, and removing or demoting a project's last admin. `--shutdown-at` stores the provider's shutdown date; nothing alerts on it yet.

## Host runbook

One-time setup on the VPS (Ubuntu/Debian, as root). Each item is also why the stack does not quietly fill the disk or run out of memory.

**Swap (2 GB).** A small buffer for memory spikes beyond the compose `mem_limit`s:

```sh
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
echo 'vm.swappiness=10' > /etc/sysctl.d/99-swap.conf && sysctl --system
```

**Unattended upgrades.** Security updates install on their own:

```sh
apt-get install -y unattended-upgrades
dpkg-reconfigure -f noninteractive unattended-upgrades   # writes /etc/apt/apt.conf.d/20auto-upgrades
```

Leave `Unattended-Upgrade::Automatic-Reboot` off; reboot by hand in a quiet hour when `/var/run/reboot-required` exists.

**Firewall: only 22, 80, 443.**

```sh
ufw default deny incoming && ufw default allow outgoing
ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp   # 443/udp is HTTP/3
ufw enable && ufw status verbose
```

Docker writes its own iptables rules and bypasses ufw for published ports, so the real guard is `compose.yaml`: only Caddy publishes ports (80, 443). Never add `ports:` to another service.

**Log rotation.** Every service in `compose.yaml` uses the `json-file` driver with `max-size: 10m` and `max-file: 3` (the `x-node`/`logging` anchor), so each container keeps at most 30 MB of logs. `infra/check-compose-secrets.mjs` (run in CI) fails if a service lacks it. Containers the worker starts (dev servers, builds, intake) use the daemon default; set the same in `/etc/docker/daemon.json` and restart Docker:

```json
{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "3" } }
```

**Weekly Docker prune (D17).** `infra/backup/docker-prune.sh`, copied by the deploy next to `backup.sh`, removes dangling images and build cache older than 7 days. It never uses `--all` and never touches volumes, because images come from `docker load` with no registry: the stack images, `${LP_RUNTIME_IMAGE}:<kitVersion>` and `${INTAKE_IMAGE}` cannot be pulled back if deleted. Crontab, as the deploy user (`VPS_USER`, which owns `/srv/page-flow` and is in the `docker` group). Cron logs go to a folder that user owns, since a non-root user cannot create files in `/var/log`:

```sh
mkdir -p /srv/page-flow/logs   # as the deploy user
crontab -e
```

```
0 * * * * /srv/page-flow/infra/backup/backup.sh >> /srv/page-flow/logs/backup.log 2>&1
0 4 * * 0 /srv/page-flow/infra/backup/docker-prune.sh >> /srv/page-flow/logs/prune.log 2>&1
```

**Container hardening check (P10.4, manual).** Run it after a change to `apps/worker/src/sandbox/docker.ts`, `compose.yaml` networks or the runtime/intake images, and before the first client project. It starts a dev container and two one-shot containers (kit build slot and `${INTAKE_IMAGE}`) through the worker's own `startDevContainer` and `runOneShot`. It checks each with `docker inspect` (non-root user, read-only rootfs, `CapDrop: ALL`, `no-new-privileges`, memory and PID limits, network `none` or the dev container's own internal network (joined only by the gateway; another project's dev server must be unreachable), no env beyond what the worker sets and no secret-like names, with canary provider keys planted in its own env). It also runs a probe inside each container (uid, `CapEff`, `NoNewPrivs`, writing `/`, DNS and TCP to Postgres and the internet). A Postgres stand-in on a separate network, plus the compose `postgres` when it runs, must be unreachable from the dev container, and a positive control proves the stand-in answers from its own network. Env values are never printed. It needs the images built locally and Docker access (the deploy user, or `sudo`):

```sh
v=$(node -p "require('./infra/kits.json').current")
docker build --build-arg KIT_VERSION="$v" -t "lp-runtime:$v" infra/lp-runtime
docker build -t page-flow-intake:latest infra/intake-image
pnpm --filter @page-flow/worker build
DOCKER_HOST=unix:///var/run/docker.sock node --env-file=.env.example apps/worker/dist/smoke/container-inspect.js
```

It ends with `container inspect: all checks passed` (exit 0) or lists each `FAIL` (exit 1). Without Docker access it prints `container inspect skipped` and exits 0. It removes everything it created. Paste its output into the PR.

## Figma smoke and mapping eval

`node apps/worker/dist/smoke/figma-smoke.js` makes one real Figma import fetch (no model, database or Docker) with `FIGMA_SMOKE_TOKEN` and `FIGMA_SMOKE_URL` and prints counts only; CI runs it as the `figma-smoke` job from the `FIGMA_SMOKE_TOKEN` secret and the `FIGMA_SMOKE_URL` variable. `EVAL_PROVIDER=anthropic EVAL_MODEL=<id> ANTHROPIC_API_KEY=… node apps/worker/dist/figma/eval/mapping-eval.js` maps the synthetic fixtures with a real model and reports per-section matches (report only). Each prints `figma smoke skipped` / `mapping eval skipped` without its inputs. The local Anthropic key on the development box is known to be invalid, so the real eval is for the owner to run. See `docs/contracts.md`, "Figma smoke and eval (P14.5)".

## Running the MVP gate

The gate (IMPLEMENTATION_PLAN P12) is two Node scripts in `infra/e2e/`. They use only Node built-ins, run on the host next to the compose stack, and make real model calls. `golden-path.mjs` covers this flow:

1. Create a project.
2. Upload a PDF brief and a PNG logo.
3. Intake, then plan.
4. Approve the plan, which generates v1.
5. Check that the dev preview returns 200.
6. Make a chat edit that places the logo (v2). The logo must be served with the right hash by the dev preview and the built preview.
7. Restore v1, which makes v3.
8. Check that GitHub has three `Builder-Version` commits. This step is skipped when no GitHub App is configured.
9. Open a share link without the builder cookie. It must return 302, then 200 with `X-Robots-Tag: noindex`. After the link is revoked, the same cookie must be refused.

For each step the script prints PASS, FAIL or SKIP, the time taken and the model cost from `llm_calls`. It stops at the first FAIL, or once the cost passes `--max-usd`, and exits 1.

`drills.mjs` runs one failure drill per flag, or all of them with `--all`:

| Flag              | What it does                                              | What must happen                                                                  |
| ----------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `--worker-kill`   | SIGKILLs the worker during an edit                        | The run ends `failed` and the workspace hash equals the last version.             |
| `--github-egress` | Makes GitHub unreachable from the worker                  | Edits and previews still work. Once GitHub is reachable again, sync catches up.   |
| `--budget`        | Seeds `llm_calls` over the daily budget for a second user | That user's run is refused before any model call, with the message on the stream. |
| `--slots`         | Fills `MAX_DEV_CONTAINERS` dev servers                    | The next session gets the built preview and no container is removed.              |

Sign-in goes through `mintSession` in `infra/e2e/lib.mjs`. It inserts a seeded user (`e2e@<GOOGLE_WORKSPACE_DOMAIN>`) and a one-day session with `docker compose exec postgres psql`, then signs the Better Auth cookie with `BETTER_AUTH_SECRET`. `.dockerignore` excludes `infra/`, so no image ever contains it.

The model registry must map every role first. For example, with Anthropic only (prices in USD per Mtok):

```sh
A="docker compose run --rm migrate node packages/db/dist/cli/admin.js"
$A model:add --provider anthropic --model claude-sonnet-5-5 --input-price 2 --output-price 10
$A model:add --provider anthropic --model claude-haiku-5-5 --input-price 0.10 --output-price 0.50
$A model:enable --provider anthropic --model claude-sonnet-5-5
$A model:enable --provider anthropic --model claude-haiku-5-5
for r in planner coder vision; do $A role:map --role $r --provider anthropic --model claude-sonnet-5-5; done
$A role:map --role fast --provider anthropic --model claude-haiku-5-5
```

**On the VPS** (production, real certificates and DNS), as the deploy user in `/srv/page-flow`. Follow [`infra/e2e/GATE_CHECKLIST.md`](infra/e2e/GATE_CHECKLIST.md) for the order, the expected output, the prerequisites and the manual checks. The deploy copies the three scripts to `infra/e2e/`, and the host needs Node 22 or later:

```sh
node infra/e2e/golden-path.mjs --env-file .env --max-usd 3
node infra/e2e/drills.mjs --all --env-file .env --max-usd 2
```

**Locally**, use the same stack with Caddy's internal CA on `*.pageflow.localhost`, published on 127.0.0.1 only (`infra/e2e/compose.e2e.yaml`):

```sh
cp infra/e2e/env.e2e.example .env.e2e        # fill the secrets and ANTHROPIC_API_KEY
sudo mkdir -p /srv/page-flow-e2e/{workspaces,previews,assets} && sudo chown -R 1000:1000 /srv/page-flow-e2e
v=$(node -p "require('./infra/kits.json').current")
docker build --build-arg KIT_VERSION="$v" -t "lp-runtime:$v" infra/lp-runtime
docker build -t page-flow-intake:latest infra/intake-image
export PF_COMPOSE="docker compose --env-file .env.e2e -f compose.yaml -f infra/e2e/compose.e2e.yaml"
$PF_COMPOSE up -d --build                    # then seed the registry as above, with $PF_COMPOSE run --rm migrate ...
node infra/e2e/golden-path.mjs --local --env-file .env.e2e --max-usd 3
node infra/e2e/drills.mjs --all --local --env-file .env.e2e --max-usd 2
```

With `--local`, the scripts trust Caddy's root certificate and send every host to 127.0.0.1. Keep the compose project name `page-flow`, because the worker finds the gateway by that label. Without a GitHub App the GitHub checks print SKIP. Paste both outputs, including the total model cost, into the P12 PR.

## Layout

```
apps/web               Next.js UI and REST API (port 3000)
apps/worker            pg-boss jobs, agent runs, Docker control, alerts
apps/preview-gateway   Preview access checks, static previews, dev-server proxy (port 8080)
packages/shared        Zod schemas, constants, token helpers
packages/db            Drizzle schema, client, migrations
infra/caddy            Caddy image with a DNS module, and the Caddyfile
infra/lp-runtime       Image for project dev and build containers, one tag per kit version
infra/project-template Files a new project starts from (copied into the worker image)
infra/kits.json        Current and supported lp-kit versions
infra/backup           Host cron scripts: hourly backup, weekly Docker prune
compose.yaml           The whole platform
Dockerfile             Targets: web, worker, preview-gateway, migrate
```

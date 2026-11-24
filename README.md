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
infra/backup           Backup script
compose.yaml           The whole platform
Dockerfile             Targets: web, worker, preview-gateway, migrate
```

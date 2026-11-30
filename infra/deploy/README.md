# Production deploy (shared VPS)

`https://landing.blinto.co`, on a VPS shared with other stacks (Kido, Bee Bot, blinto-admin-db).
page-flow must not touch them: it runs as its own compose project `page-flow` in
`/srv/page-flow`, owns no host ports beyond one private one, and its scripts only prune
images labelled `com.page-flow=1`.

## Shape

- **Edge:** the host's `kido-caddy-1` holds 80/443 and does TLS (Let's Encrypt). page-flow's own
  `caddy` service is off (compose profile `standalone-edge`). The site block
  [`page-flow.caddy`](page-flow.caddy) lives in `/etc/kido/caddy-sites.d/`, which Kido's deploys
  keep. It proxies to `web`, which is published on the docker0 gateway `172.17.0.1:3410`
  (`WEB_BIND`/`WEB_PORT` in `.env`). Nothing listens publicly.
- **Limits:** every service has `mem_limit` and `cpus`; logs are json-file, 10 MB × 3.
- **userns-remap:** dockerd remaps uids, so the bind-mounted data dirs
  (`workspaces`, `previews`, `assets`) are owned by `101000:101000` (container uid 1000), and
  `docker-proxy` runs with `userns_mode: host` to open the socket.
- **Secrets:** `/srv/page-flow/.env` (0600, user `deploy`), never in git or CI. `IMAGE_TAG` in it
  is managed by `deploy.sh`.

## Pipeline

`CI` (build, lint, typecheck, format, compose secret check, migrations, tests) → on success on
`main`, `Deploy` builds the images tagged with the commit SHA, streams them to the VPS over SSH
as user `deploy` (pinned host key), and runs `infra/deploy/deploy.sh <sha>`:

1. `pg_dump` to `backups/` (newest 10 kept)
2. `migrate`
3. `docker compose up --wait` (container healthchecks) and a probe of `/api/health`
4. any failure → previous tag restored automatically, job fails
5. images of the last 3 releases are kept, older page-flow images pruned

Then the job checks `https://landing.blinto.co/api/health`.

GitHub settings: environment `production`; secrets `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY`,
`VPS_KNOWN_HOSTS` (and `NPM_TOKEN` once a non-fixture kit is supported); variable `APP_URL`.

## Operate

```sh
cd /srv/page-flow
docker compose ps                     # state and health
docker compose logs -f --tail 100 web worker
cat .releases                         # release history, last line is live
infra/deploy/deploy.sh rollback       # or Actions → Deploy → Run workflow → rollback
infra/deploy/deploy.sh <sha12>        # redeploy any release still on disk
```

Rollback does not undo migrations. If one must be undone, restore the matching dump:
`docker compose exec -T postgres pg_restore -U pageflow -d pageflow --clean < backups/<file>.dump`.

## Not done yet

- **Previews** (`<slug>.preview.` / `<slug>.dev.landing.blinto.co`) need wildcard DNS records and
  a wildcard certificate (DNS-01). The shared edge is a stock Caddy without a DNS module, so this
  needs a decision (e.g. Cloudflare-proxied wildcard with an origin certificate). Until then
  `preview-gateway` runs but is not exposed.
- **Off-site backups:** `infra/backup/backup.sh` needs restic and rclone set up on the host.
  `infra/backup/docker-prune.sh` must not run here: it prunes every stack's images and cache.

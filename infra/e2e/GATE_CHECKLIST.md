# MVP gate checklist (P12, production VPS)

The operator runs this on the production VPS, with production config, before the first client project. Paste every command's output into the release notes. The scripts are explained in README "Running the MVP gate"; this file covers the order, what you should see, and the manual checks the scripts cannot do.

Tick a box only after you see the expected result. If a step fails, stop there: P12 stays open, and the failing step is named as the blocker in `IMPLEMENTATION_PLAN.md`.

## 0. Prerequisites (blocking: "before the first client project")

| #   | Prerequisite                                                                                                           | Status (2026-11-29)                                                                               |
| --- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 0.1 | Local gate passed with a real model (P12b Part A): `golden-path.mjs` and `drills.mjs --all` on the e2e stack           | **Blocking.** The Anthropic key in `.env.e2e` still returns 401. Nothing model-driven has run yet |
| 0.2 | P11.4 restore drill done on a scratch VPS and written up in the README (section 6 below)                               | **Blocking.** Not done                                                                            |
| 0.3 | P2.5 / P11.6 memory numbers recorded in the services table (section 7 below)                                           | **Blocking.** Not done                                                                            |
| 0.4 | D27 (share link scope) decided in `docs/architecture.md`                                                               | **Blocking** for step 9 (a client opens a share link). Deferred, owner: project owner             |
| 0.5 | D28 (which kit the production gate runs on: `0.0.0-fixture` or a published `lp-kit`) decided in `docs/architecture.md` | **Blocking.** Open                                                                                |
| 0.6 | GitHub Actions billing fixed, `ci.yml` green on `main`                                                                 | **Blocking** (deploy goes through `deploy.yml`)                                                   |
| 0.7 | GitHub App created and installed on the org named by `GITHUB_ORG`                                                      | Missing: the GitHub step and `--github-egress` catch-up print SKIP until it exists                |

## 1. VPS `.env`

`/srv/page-flow/.env`, mode 600, owned by the deploy user. Use `.env.example` as the template. Besides the secrets, the gate needs these values:

- [ ] `LP_KIT_VERSION`: the version from D28, and it must be listed in `infra/kits.json` `supported`
- [ ] `INTAKE_IMAGE=page-flow-intake:latest`
- [ ] `ASSETS_HOST_DIR`, `WORKSPACES_HOST_DIR`, `PREVIEWS_HOST_DIR` exist and are owned by uid 1000
- [ ] `ANTHROPIC_API_KEY` is valid. Check it with no model cost:
  ```sh
  curl -s -o /dev/null -w '%{http_code}\n' https://api.anthropic.com/v1/models \
    -H "x-api-key: $(grep -oP '^ANTHROPIC_API_KEY=\K.*' .env)" -H 'anthropic-version: 2023-06-01'
  ```
  Expected: `200`.
- [ ] `PROVIDER_KEY_SECRET` is 32 bytes, base64 (`openssl rand -base64 32`), and in the company password manager: losing it makes every saved user API key unreadable
- [ ] `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_ORG`, `GITHUB_WEBHOOK_SECRET`
- [ ] `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_WORKSPACE_DOMAIN` (the real Workspace domain)
- [ ] `GOOGLE_CHAT_WEBHOOK_URL` (section 5 needs it)
- [ ] `RESTIC_REPOSITORY`, `RESTIC_PASSWORD`, which are also in the company password manager

Validate the file without starting anything: `docker compose config --quiet && echo ok`. Expected: `ok`.

## 2. Deploy

Push to `main`, or re-run the latest `Deploy` workflow. Expected: the job is green, and its last step shows `docker compose run --rm migrate` followed by `up -d`. Then, on the VPS:

```sh
cd /srv/page-flow
docker compose ps --format '{{.Service}} {{.State}}'       # every service "running"; migrate is absent (one-shot)
curl -s -o /dev/null -w '%{http_code}\n' "$(grep -oP '^APP_URL=\K.*' .env)/api/health"   # 200
docker image ls lp-runtime                                  # one tag per infra/kits.json "supported" entry
```

- [ ] Deploy green, services running, health 200, `lp-runtime:<LP_KIT_VERSION>` present

## 3. Model registry

Run this once per box. It is the README "Running the MVP gate" block, with `A="docker compose run --rm migrate node packages/db/dist/cli/admin.js"`. Each change writes a `model.change` audit row.

- [ ] Every role (`planner`, `coder`, `vision`, `fast`) is mapped. The golden path's `preflight` step prints the mapping.

## 4. Scripted gate

Run these as the deploy user in `/srv/page-flow`. The host needs Node 22 or later.

```sh
node infra/e2e/golden-path.mjs --env-file .env --max-usd 3 | tee gate-golden-path.txt
node infra/e2e/drills.mjs --all --env-file .env --max-usd 2 | tee gate-drills.txt
```

Run `drills.mjs` after `golden-path.mjs`, with no deploy in between: the drills clone the approved spec that the golden path leaves behind. Each line reads `PASS|FAIL|SKIP  <step>  <seconds>s  $<cost>`. The last line is `PASS  total …s, model cost $… (cap $…)`, and the exit code is 0.

Expected `golden-path.mjs` steps, all PASS:

| Step                                | Expected note                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------- |
| `preflight`                         | `roles: fast=…, planner=…, …` and `signed in as the seeded Workspace user e2e@…`      |
| `create project`                    | `gate-xxxxxx (<uuid>)`                                                                |
| `upload brief PDF and logo`         | `logo processed as /assets/<sha256>.png`                                              |
| `intake`, `plan`                    | the run reaches `succeeded`                                                           |
| `approve and generate (v1)`         | version 1 exists                                                                      |
| `dev preview 200`                   | `https://<slug>.dev.<ROOT_DOMAIN>/ 200`                                               |
| `chat edit with the logo (v2)`      | `v2 manifest carries public/assets/<sha256>.png`                                      |
| `logo renders: dev preview`         | `image/png, … bytes, hash matches`                                                    |
| `logo renders: built preview`       | `served with the right hash and referenced from /assets/index-….js`                   |
| `restore v1 (v3)`                   | `workspace on disk equals v1` (or `manifest check only` when the dir is not readable) |
| `GitHub: 3 Builder-Version commits` | `<org>/<repo>: commits with Builder-Version 1, 2, 3`. SKIP only if 0.7 is missing     |
| `share link: 302 then 200, noindex` | `302 -> 200, X-Robots-Tag: noindex…`, then `after revoke … 302 /api/preview-auth`     |

The total model cost is printed on the last line. It must be at most $3.

Expected `drills.mjs --all` steps, all PASS:

| Drill           | Expected note                                                                                                                                  |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `worker-kill`   | `run failed: …`, no new version, and `workspace hash equals v<n> (<hash>)`: the workspace equals the last manifest                             |
| `github-egress` | `api.github.com unreachable from the worker`, the built preview shows the edit marker, then `v<n> pushed as <sha>`                             |
| `budget`        | `stream: "Daily AI budget used up…"` and `0 model calls for the run`                                                                           |
| `slots`         | `mode=built, … 200`, `still running, none removed: …`, then `edit queued and ran on the built-preview project; built preview shows "<marker>"` |

- [ ] `gate-golden-path.txt`: every step PASS (SKIP only for a missing owner input, named), cost ≤ $3
- [ ] `gate-drills.txt`: every drill PASS, worker-kill hash equals the last manifest
- [ ] The slots drill's queued edit shows up in the built preview (the P12.2 acceptance)

## 5. Manual checks

These need a person and a real browser.

- [ ] **Real Google sign-in.** In a normal browser window, open `APP_URL` and sign in with a `GOOGLE_WORKSPACE_DOMAIN` account. Expected: you land on the project list. `docker compose exec postgres psql -U pageflow -d pageflow -c "select action, created_at from audit_log where action like 'auth.%' order by created_at desc limit 3;"` shows `auth.sign_in`.
- [ ] **An outside-domain account is refused.** In a private window, sign in with a Google account outside the Workspace domain (for example a personal Gmail). Expected: the app refuses the sign-in and creates no session. The same query shows `auth.sign_in_refused`, with no email stored.
- [ ] **A client opens a share link** (needs 0.4). In the builder, create a share link for the gate project. Open it in a private window in another browser profile, with no builder cookie. Expected: the page renders, and the response has `X-Robots-Tag: noindex` (check it in the devtools Network tab). Revoke the link and reload. Expected: you are sent to sign-in.
- [ ] **The low-disk alert reaches Google Chat.** The alert fires below 10% free on the `PREVIEWS_HOST_DIR` filesystem, and the cron runs every 5 minutes. Fill the disk on purpose, then remove the file at once:
  ```sh
  P=$(grep -oP '^PREVIEWS_HOST_DIR=\K.*' .env)
  df -B1 --output=size,avail "$P" | tail -1 | {
    read size avail; fill=$(( avail - size * 8 / 100 )); echo "filling $((fill / 1048576)) MiB"
    [ "$fill" -gt 0 ] && fallocate -l "$fill" "$P/.gate-disk-fill"; }
  # wait up to 5 minutes for "Low disk: …% free on previews volume" in the Chat space, then:
  rm -f "$P/.gate-disk-fill"; df -h "$P"
  ```
  Expected: one Chat message saying `Low disk: …`. After the file is removed, no repeat message comes within the de-duplication window. Do this in a quiet hour, because new builds may fail while the disk is full.
- [ ] **Outside health ping.** `health.yml` is green on the Actions tab (it uses `vars.HEALTH_URL`).

## 6. Restore drill (P11.4, done once before the first client project)

Do this on a scratch VPS, never on production. It follows `docs/architecture.md` "Recovery".

1. Install Docker, restic (0.17 or later) and rclone, and configure the same rclone Google Drive remote.
2. Copy `.env` from the password manager to `/srv/page-flow/.env`. Create the host folders, owned by uid 1000. Copy the images (`docker save` on production, then `docker load`) and `compose.yaml`.
3. Restore the database:
   ```sh
   export RESTIC_REPOSITORY=… RESTIC_PASSWORD=…
   restic snapshots --tag db | tail -3
   docker compose up -d postgres
   restic dump latest --tag db pageflow.dump | docker compose exec -T postgres pg_restore -U pageflow -d pageflow --clean --if-exists
   ```
4. Restore the assets: `restic restore latest --tag assets --target /` (the snapshot holds the absolute `ASSETS_HOST_DIR` path). Then `chown -R 1000:1000 "$ASSETS_HOST_DIR"`.
5. Bring the stack up with `docker compose run --rm migrate && docker compose up -d`. Point a test DNS name at the box, or use `/etc/hosts`.
6. Check the result: health returns 200; `select count(*) from versions;` matches production at backup time; opening a restored project's history and restoring an older version works (this exercises the asset re-hash, D20); the built preview serves an uploaded image.
7. Write the drill up in the README, under "Host runbook": the date, the snapshot age, the time taken, and anything that differed from these steps. Then tick P11.4.

- [ ] Restore drill done and written up

## 7. Memory numbers (P2.5 / P11.6)

On production, while one dev container is running and one preview build is in progress (for example, right after a golden-path chat edit), run:

```sh
docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.MemPerc}}'
free -m
```

Record the peak for every service, and for one `pf-dev-*` and one build container, against the table in `docs/architecture.md` "Services and RAM budget". Update the `compose.yaml` `mem_limit`s in an L7 PR if they are wrong. Then tick P2.5 (one dev plus one build) and P11.6 (the week-1 numbers).

- [ ] Numbers recorded in the services table

## 8. Close-out

- [ ] Paste `gate-golden-path.txt`, `gate-drills.txt` and the manual-check results into the release notes.
- [ ] In `IMPLEMENTATION_PLAN.md`, tick P12.1–P12.4 only if every box above is ticked. Otherwise leave P12 open and name each blocker.

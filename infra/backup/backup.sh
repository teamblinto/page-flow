#!/usr/bin/env bash
# Hourly host cron, e.g.:  0 * * * * /srv/page-flow/infra/backup/backup.sh >> /srv/page-flow/logs/backup.log 2>&1
# Needs restic and rclone on the host; RESTIC_REPOSITORY (rclone:<gdrive-remote>:<path>) and
# RESTIC_PASSWORD come from the platform .env. Restore drill: see docs/architecture.md (Operations).
set -euo pipefail

cd "${PAGE_FLOW_DIR:-/srv/page-flow}"
# Read only the keys we need; sourcing .env would choke on the multi-line GitHub App key.
while IFS='=' read -r k v; do
  v=${v%\"}; v=${v#\"}; v=${v%\'}; v=${v#\'}
  case "$k" in RESTIC_REPOSITORY|RESTIC_PASSWORD|ASSETS_HOST_DIR) export "$k=$v" ;; esac
done < .env
: "${RESTIC_REPOSITORY:?}" "${RESTIC_PASSWORD:?}"

# --stdin-from-command (restic >= 0.17) is --stdin fed by pg_dump, but drops the snapshot if pg_dump fails.
restic backup --tag db --stdin-filename pageflow.dump --stdin-from-command -- \
  docker compose exec -T postgres pg_dump -U pageflow -d pageflow --format=custom

restic backup --tag assets "${ASSETS_HOST_DIR:-/srv/page-flow/assets}"

restic forget --prune --keep-hourly 24 --keep-daily 14 --keep-weekly 8 --keep-monthly 12

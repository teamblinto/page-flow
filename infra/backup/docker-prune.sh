#!/usr/bin/env bash
# Weekly host cron (D17), next to the backup cron, e.g.:
#   0 4 * * 0 /srv/page-flow/infra/backup/docker-prune.sh >> /srv/page-flow/logs/prune.log 2>&1
# Images arrive by `docker load` and there is no registry, so a pruned image cannot be pulled back.
# That is why image prune never gets --all: tagged images (page-flow/*:latest,
# ${LP_RUNTIME_IMAGE}:<kitVersion>, ${INTAKE_IMAGE}) stay even when no container uses them.
# Only dangling images (old :latest layers left by each deploy) and build cache older than a week go.
# Volumes are never pruned.
set -euo pipefail

echo "$(date -Is) docker prune start"
docker image prune --force --filter until=168h
docker builder prune --force --filter until=168h
docker system df

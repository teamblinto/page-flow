#!/usr/bin/env bash
# Runs on the VPS, from CI or by hand:
#   deploy.sh <tag>     roll out page-flow/*:<tag> (images already `docker load`ed)
#   deploy.sh rollback  go back to the release before the current one
# Health-gated: if migrate, `up --wait` or the health probe fails, the previous tag is restored.
# Touches only the `page-flow` compose project and images labelled com.page-flow=1.
set -euo pipefail

cd "${PAGE_FLOW_DIR:-/srv/page-flow}"
exec 9>.deploy.lock
flock -n 9 || { echo "another deploy holds .deploy.lock" >&2; exit 1; }

log() { echo "$(date -Is) $*"; }
envval() { sed -n "s/^$1=//p" .env | tail -n1; }
set_tag() { sed -i '/^IMAGE_TAG=/d' .env && echo "IMAGE_TAG=$1" >> .env; }
up() { docker compose up -d --no-build --remove-orphans --wait --wait-timeout 180; }
probe() {
  local url="http://$(envval WEB_BIND):$(envval WEB_PORT)/api/health" i
  for i in 1 2 3 4 5 6; do curl -fsS --max-time 5 "$url" >/dev/null && return 0; sleep 5; done
  return 1
}

touch .releases
current=$(envval IMAGE_TAG)
arg=${1:?usage: deploy.sh <tag> | rollback}

if [ "$arg" = rollback ]; then
  target=$(grep -vx "$current" .releases | tail -n1 || true)
  [ -n "$target" ] || { echo "no earlier release to roll back to" >&2; exit 1; }
  log "rollback $current -> $target (schema stays as is; restore backups/ if a migration must be undone)"
else
  target=$arg
fi

for s in web worker preview-gateway migrate; do
  docker image inspect "page-flow/$s:$target" >/dev/null
done

# Point-in-time dump before any migration; the newest 10 are kept.
if [ -n "$(docker compose ps -q postgres 2>/dev/null)" ]; then
  mkdir -p backups
  f="backups/pre-$target-$(date +%Y%m%dT%H%M%S).dump"
  docker compose exec -T postgres pg_dump -U pageflow -d pageflow --format=custom > "$f"
  log "db backup $f ($(du -h "$f" | cut -f1))"
  ls -1t backups/*.dump | tail -n +11 | xargs -r rm --
fi

restore() {
  log "FAILED on $target; restoring ${current:-nothing}"
  docker compose logs --tail 80 web worker preview-gateway || true
  if [ -n "$current" ]; then set_tag "$current"; up || true; fi
  exit 1
}

set_tag "$target"
log "migrate"
docker compose run --rm migrate || restore
log "up $target"
up || restore
probe || restore

[ "$(tail -n1 .releases)" = "$target" ] || echo "$target" >> .releases
log "live: $target"

# Keep the images of the last 3 releases; drop older page-flow tags and our dangling layers only.
keep=$(tail -n3 .releases)
for s in web worker preview-gateway migrate; do
  docker image ls "page-flow/$s" --format '{{.Tag}}' | while read -r t; do
    grep -qx "$t" <<<"$keep" || docker image rm "page-flow/$s:$t" >/dev/null || true
  done
done
docker image prune -f --filter label=com.page-flow=1 >/dev/null

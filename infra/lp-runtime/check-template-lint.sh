#!/bin/sh
# Usage: infra/lp-runtime/check-template-lint.sh lp-runtime:<kitVersion>
# Lints the project template plus lint-fixture/X.tsx as a custom section, offline inside the
# image. Passes only if ESLint fails and names every banned API.
set -eu
image=${1:?usage: $0 <lp-runtime image>}
here=$(cd "$(dirname "$0")" && pwd)
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cp -R "$here/../project-template/." "$dir/"
mkdir -p "$dir/src/sections/custom"
cp "$here/lint-fixture/X.tsx" "$dir/src/sections/custom/X.tsx"

# Piped in as a tar rather than bind-mounted, so host paths and uids (CI, Windows) do not matter.
if out=$(tar -C "$dir" -cf - . | docker run -i --rm --network none "$image" \
  sh -c 'mkdir /tmp/p && tar -xf - -C /tmp/p && cd /tmp/p && eslint .' 2>&1); then
  echo "$out"
  echo 'FAIL: template lint passed a custom section that calls fetch' >&2
  exit 1
fi
echo "$out"
for api in "'fetch'" 'window.fetch' XMLHttpRequest WebSocket 'eval can be harmful' 'Function constructor' 'import() of a URL'; do
  case $out in
    *"$api"*) ;;
    *) echo "FAIL: lint output does not name $api" >&2; exit 1 ;;
  esac
done
echo 'ok: template lint rejects every banned API'

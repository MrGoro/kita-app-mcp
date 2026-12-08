#!/usr/bin/env bash
set -euo pipefail

# Container smoke for the built image, in two phases that share one disposable
# workspace and token:
# 1. The synthetic fixture service (explicit `fixture serve` command) keeps the
#    published test endpoint synthetic and byte-identical.
# 2. The production default entrypoint (the shipped CMD `serve http`) proves
#    bearer auth, the exactly six read tools by default, the owner-only state
#    directory of the non-root user and state that survives a container
#    replacement.
# The state stays synthetic and disposable: a fresh named volume removed on
# cleanup and no session file, so no request ever reaches the real upstream.

cd "$(dirname "$0")/.."
smoke_dir="$(mktemp -d)"
export KITAPLUS_MCP_TOKEN_FILE="$smoke_dir/token"
tested_image="${1:-}"
export KITAPLUS_IMAGE="${tested_image:-kitaplus-mcp:smoke-${smoke_dir##*.}}"

compose_for() {
  local override="$1"
  shift
  docker compose --project-name "kitaplus-smoke-$$" -f compose.yaml -f "$override" "$@"
}

cleanup() {
  compose_for "$smoke_dir/production.yaml" down --timeout 5 --volumes
  if [[ -z "$tested_image" ]]; then
    docker image rm "$KITAPLUS_IMAGE" >/dev/null 2>&1 || true
  fi
  rm -r -- "$smoke_dir"
}
trap cleanup EXIT

node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))' >"$KITAPLUS_MCP_TOKEN_FILE"
# The directory is private on the host. A non-root user reads this file in the container.
chmod 644 "$KITAPLUS_MCP_TOKEN_FILE"
cat >"$smoke_dir/fixture.yaml" <<'YAML'
services:
  kitaplus-mcp:
    ports:
      - "127.0.0.1::3000"
    # The image defaults to the production endpoint; the smoke run keeps the
    # fixture service explicit so the published test endpoint stays synthetic.
    command: ["fixture", "serve"]
YAML
cat >"$smoke_dir/production.yaml" <<'YAML'
services:
  kitaplus-mcp:
    ports:
      - "127.0.0.1::3000"
    # No command override: the image default entrypoint is what ships.
YAML

docker compose -f compose.yaml config --format json | node -e '
  const config = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (config.services["kitaplus-mcp"].ports?.length) throw Error("The default Compose configuration publishes a port.");
'
if [[ -n "$tested_image" ]]; then
  compose_for "$smoke_dir/fixture.yaml" up --no-build --pull never --wait --wait-timeout 35
else
  compose_for "$smoke_dir/fixture.yaml" up --build --wait --wait-timeout 35
fi
test "$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Config.User}}' "$KITAPLUS_IMAGE")" = "linux/amd64 node"
test "$(compose_for "$smoke_dir/fixture.yaml" exec -T kitaplus-mcp node -p 'process.getuid()')" != 0
test "$(compose_for "$smoke_dir/fixture.yaml" exec -T kitaplus-mcp node -p 'process.arch')" = x64

address="$(compose_for "$smoke_dir/fixture.yaml" port kitaplus-mcp 3000)"
KITAPLUS_FIXTURE_URL="http://$address/mcp" \
  node --test --test-name-pattern '^HTTP protects' packages/mcp/test/fixtures.test.mjs

# A fresh disposable state volume for the production phase.
compose_for "$smoke_dir/fixture.yaml" down --timeout 5 --volumes
compose_for "$smoke_dir/production.yaml" up -d --wait --wait-timeout 35

address="$(compose_for "$smoke_dir/production.yaml" port kitaplus-mcp 3000)"
KITAPLUS_PRODUCTION_URL="http://$address/mcp" \
  node --test packages/mcp/test/production-endpoint.test.mjs

# The state directory belongs to the non-root user and stays owner-only.
compose_for "$smoke_dir/production.yaml" exec -T kitaplus-mcp node -e '
  const fs = require("node:fs");
  const info = fs.statSync("/data");
  if (info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) process.exit(1);
'
# A container replacement keeps the state volume: the installation key survives
# unchanged. Only its digest is compared, the secret value stays out of the log.
key_before="$(compose_for "$smoke_dir/production.yaml" exec -T kitaplus-mcp sha256sum /data/installation-key | cut -d " " -f1)"
test -n "$key_before"
compose_for "$smoke_dir/production.yaml" up -d --force-recreate --wait --wait-timeout 35
key_after="$(compose_for "$smoke_dir/production.yaml" exec -T kitaplus-mcp sha256sum /data/installation-key | cut -d " " -f1)"
test "$key_before" = "$key_after"
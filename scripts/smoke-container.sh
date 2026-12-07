#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
smoke_dir="$(mktemp -d)"
export KITAPLUS_MCP_TOKEN_FILE="$smoke_dir/token"
tested_image="${1:-}"
export KITAPLUS_IMAGE="${tested_image:-kitaplus-mcp:smoke-${smoke_dir##*.}}"
compose=(docker compose --project-name "kitaplus-smoke-$$" -f compose.yaml -f "$smoke_dir/compose.yaml")

cleanup() {
  "${compose[@]}" down --timeout 5 --volumes
  if [[ -z "$tested_image" ]]; then
    docker image rm "$KITAPLUS_IMAGE" >/dev/null 2>&1 || true
  fi
  rm -r -- "$smoke_dir"
}
trap cleanup EXIT

node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))' >"$KITAPLUS_MCP_TOKEN_FILE"
# The directory is private on the host. A non-root user reads this file in the container.
chmod 644 "$KITAPLUS_MCP_TOKEN_FILE"
cat >"$smoke_dir/compose.yaml" <<'YAML'
services:
  kitaplus-mcp:
    ports:
      - "127.0.0.1::3000"
    # The image defaults to the production endpoint; the smoke run keeps the
    # fixture service explicit so the published test endpoint stays synthetic.
    command: ["fixture", "serve"]
YAML

docker compose -f compose.yaml config --format json | node -e '
  const config = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (config.services["kitaplus-mcp"].ports?.length) throw Error("The default Compose configuration publishes a port.");
'
if [[ -n "$tested_image" ]]; then
  "${compose[@]}" up --no-build --pull never --wait --wait-timeout 35
else
  "${compose[@]}" up --build --wait --wait-timeout 35
fi
test "$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Config.User}}' "$KITAPLUS_IMAGE")" = "linux/amd64 node"
test "$("${compose[@]}" exec -T kitaplus-mcp node -p 'process.getuid()')" != 0
test "$("${compose[@]}" exec -T kitaplus-mcp node -p 'process.arch')" = x64

address="$("${compose[@]}" port kitaplus-mcp 3000)"
KITAPLUS_FIXTURE_URL="http://$address/mcp" \
  node --test --test-name-pattern '^HTTP protects' packages/mcp/test/fixtures.test.mjs

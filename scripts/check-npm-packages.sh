#!/usr/bin/env bash
set -euo pipefail

destination="${1:?Usage: check-npm-packages.sh <tarball-directory>}"
mkdir -p "$destination"
destination="$(cd "$destination" && pwd -P)"
cd "$(dirname "$0")/.."

consumer="$(mktemp -d)"
trap 'rm -rf -- "$consumer"' EXIT

npm pack --workspace kitaplus-client --workspace kitaplus-mcp \
  --ignore-scripts --pack-destination "$destination" --json > "$consumer/pack.json"

node --input-type=module - "$consumer/pack.json" <<'NODE'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const packages = JSON.parse(readFileSync(process.argv[2], "utf8"));
for (const name of ["kitaplus-client", "kitaplus-mcp"]) {
  const { files, filename } = packages[name];
  const paths = files.map(({ path }) => path);
  for (const required of ["README.md", "LICENSE", "package.json"]) {
    assert(paths.includes(required), `${filename} lacks ${required}`);
  }
  for (const path of paths) {
    const allowed = /^(dist\/|README\.md$|LICENSE$|package\.json$)/.test(path)
      || (name === "kitaplus-mcp" && /^fixtures\/original\.(pdf|docx)$/.test(path));
    assert(allowed, `${filename} contains unexpected file ${path}`);
  }
  console.log(`${filename}: verified ${paths.length} entries`);
}
NODE

printf '{"private":true}\n' > "$consumer/package.json"
client_tarball="$(jq -er '.["kitaplus-client"].filename' "$consumer/pack.json")"
mcp_tarball="$(jq -er '.["kitaplus-mcp"].filename' "$consumer/pack.json")"
npm --prefix "$consumer" install --ignore-scripts --no-audit --no-fund \
  "$destination/$client_tarball" "$destination/$mcp_tarball"
"$consumer/node_modules/.bin/kitaplus-mcp" --help >/dev/null
KITAPLUS_VERIFY_MCP_PACKAGE_DIR="$consumer/node_modules/kitaplus-mcp" \
  node scripts/verify-originals.mjs

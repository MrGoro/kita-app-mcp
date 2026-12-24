#!/usr/bin/env bash
set -euo pipefail

directory="${1:?Usage: publish-npm.sh <tarball-directory>}"
version="${RELEASE_VERSION:?}"
tag="v$version"
registry="https://registry.npmjs.org"
packages=(kitaplus-client kitaplus-mcp)

test "$(gh api "repos/$GITHUB_REPOSITORY" --jq .visibility)" = public
test "$(gh api "repos/$GITHUB_REPOSITORY/releases/tags/$tag" --jq '.draft or .prerelease')" = false

scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT

npm_integrity() {
  # A missing version can be published. Authentication or transport errors
  # must stop the release instead of being mistaken for a missing version.
  local status
  status="$(curl --silent --show-error --retry 3 --max-time 20 --output "$scratch/npm.json" \
    --write-out '%{http_code}' "$registry/$1/$version")" || return 1
  case "$status" in
    200) jq -er .dist.integrity "$scratch/npm.json" ;;
    404) return 0 ;;
    *) printf 'npm registry returned HTTP %s for %s@%s\n' "$status" "$1" "$version" >&2; return 1 ;;
  esac
}

npm_latest() {
  curl --fail --silent --show-error --retry 3 --max-time 20 \
    "$registry/-/package/$1/dist-tags" | jq -r '.latest // empty'
}

for package in "${packages[@]}"; do
  tarball="$directory/$package-$version.tgz"
  expected="$(node -e 'const hash = require("node:crypto").createHash("sha512"); hash.update(require("node:fs").readFileSync(process.argv[1])); console.log("sha512-" + hash.digest("base64"));' "$tarball")"
  published="$(npm_integrity "$package")"
  if [[ -z "$published" ]]; then
    npm publish "$tarball" --access public --tag release --ignore-scripts --registry "$registry"
    for delay in 0 1 2 4 8; do
      sleep "$delay"
      published="$(npm_integrity "$package")"
      [[ -z "$published" ]] || break
    done
  fi
  if [[ "$published" != "$expected" ]]; then
    echo "Published integrity does not match the tested tarball for $package@$version." >&2
    exit 1
  fi
done

# An older retry must not move latest back to a previous release.
latest_tag="$(gh repo view "$GITHUB_REPOSITORY" --json latestRelease --jq '.latestRelease.tagName // ""')"
if [[ "$tag" == "$latest_tag" ]]; then
  for package in "${packages[@]}"; do
    current="$(npm_latest "$package")"
    if [[ "$current" != "$version" ]]; then
      npm dist-tag add "$package@$version" latest --registry "$registry"
      test "$(npm_latest "$package")" = "$version"
    fi
  done
fi

# shellcheck disable=SC2016 # Literal backticks format the Markdown summary.
printf 'Release `%s`\n\n- npm: `%s@%s`, `%s@%s`\n' \
  "$tag" "${packages[0]}" "$version" "${packages[1]}" "$version" >> "$GITHUB_STEP_SUMMARY"

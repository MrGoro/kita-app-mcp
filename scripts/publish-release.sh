#!/usr/bin/env bash
set -euo pipefail

directory="${1:?Usage: publish-release.sh <tarball-directory>}"
version="${RELEASE_VERSION:?}"
tag="v$version"
digest="${RELEASE_IMAGE_DIGEST:?}"
image="ghcr.io/$(printf '%s' "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')"
registry="https://registry.npmjs.org"
packages=(kitaplus-client kitaplus-mcp)

test "$(gh api "repos/$GITHUB_REPOSITORY" --jq .visibility)" = public
test "$(gh api "repos/$GITHUB_REPOSITORY/releases/tags/$tag" --jq '.draft or .prerelease')" = false

scratch="$(mktemp -d)"
export DOCKER_CONFIG="$scratch/docker"
trap 'rm -rf -- "$scratch"' EXIT

registry_digest() {
  docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' | jq -er .digest
}

tag_image() {
  docker buildx imagetools create --prefer-index=false --tag "$1" "$image@$digest"
  test "$(registry_digest "$1")" = "$digest"
}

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

printf '%s' "$GH_TOKEN" | docker login ghcr.io --username "$GITHUB_ACTOR" --password-stdin
version_tag="$image:$tag"
if existing_digest="$(registry_digest "$version_tag" 2> "$scratch/image-error")"; then
  if [[ "$existing_digest" != "$digest" ]]; then
    echo "Refusing to overwrite $version_tag with a different digest." >&2
    exit 1
  fi
elif grep -Fq "$version_tag: not found" "$scratch/image-error"; then
  tag_image "$version_tag"
else
  cat "$scratch/image-error" >&2
  exit 1
fi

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

# Use GitHub's designated latest stable release so an older retry does not
# roll back either registry when another release is already marked latest.
latest_tag="$(gh api "repos/$GITHUB_REPOSITORY/releases/latest" --jq .tag_name)"
if [[ "$tag" == "$latest_tag" ]]; then
  for package in "${packages[@]}"; do
    current="$(npm_latest "$package")"
    if [[ "$current" != "$version" ]]; then
      npm dist-tag add "$package@$version" latest --registry "$registry"
      test "$(npm_latest "$package")" = "$version"
    fi
  done
  tag_image "$image:latest"
fi

# shellcheck disable=SC2016 # Literal backticks format the Markdown summary.
printf 'Release `%s`\n\n- npm: `%s@%s`, `%s@%s`\n- GHCR: `%s` (`%s`)\n' \
  "$tag" "${packages[0]}" "$version" "${packages[1]}" "$version" "$version_tag" "$digest" >> "$GITHUB_STEP_SUMMARY"

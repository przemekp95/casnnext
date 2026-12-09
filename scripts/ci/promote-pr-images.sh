#!/usr/bin/env bash
set -euo pipefail

temp="$(mktemp -d)"
trap 'rm -rf "$temp"' EXIT
tree="$(git rev-parse HEAD^{tree})"

publish() {
  local name="$1" digest="$2" output="$3"
  local source="$name@$digest"
  local base_labels base_layers published published_layers
  local layer_format='{{json .RootFS.Layers}}'
  docker pull "$source"
  base_labels="$(docker image inspect --format '{{json .Config.Labels}}' "$source")"
  jq -e --arg tree "$tree" --arg checkout "$TESTED_CHECKOUT" \
    '."org.opencontainers.image.revision" == $checkout and ."io.casn.git-tree" == $tree' \
    <<< "$base_labels" >/dev/null
  base_layers="$(docker image inspect --format "$layer_format" "$source")"

  # The wrapper changes image metadata only. The image filesystem layers are inherited by digest.
  printf 'FROM %s\n' "$source" | docker buildx build --push --provenance=false \
    --platform linux/amd64 --label "org.opencontainers.image.revision=$GITHUB_SHA" \
    --label "io.casn.tested-revision=$TESTED_CHECKOUT" \
    --tag "$name:$GITHUB_SHA" --metadata-file "$temp/$output" \
    --file - "$temp"
  published="$(jq -er '."containerimage.digest" | select(test("^sha256:[a-f0-9]{64}$"))' "$temp/$output")"
  docker pull "$name@$published"
  published_layers="$(docker image inspect --format "$layer_format" "$name@$published")"
  if [[ "$base_layers" != "$published_layers" ]]; then
    echo "Promoted filesystem layers differ from the tested image for $name." >&2
    return 1
  fi
  docker tag "$name@$published" "$name:main"
  docker push "$name:main"
  printf '%s=%s\n' "$output" "$published" >> "$GITHUB_OUTPUT"
}
publish "ghcr.io/$GITHUB_REPOSITORY" "$APP_DIGEST" app_digest &
app_pid=$!
publish "ghcr.io/$GITHUB_REPOSITORY_OWNER/casn-nginx" "$NGINX_DIGEST" nginx_digest &
nginx_pid=$!
status=0
wait "$app_pid" || status=1
wait "$nginx_pid" || status=1
exit "$status"

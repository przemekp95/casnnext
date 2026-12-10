#!/usr/bin/env bash
set -euo pipefail

[[ $# == 0 || ( $# == 1 && "$1" == --apply ) ]] || exit 2
readonly mode="${1:---dry-run}"
readonly keep_latest=4
readonly max_removals=4
readonly digest_pattern='^sha256:[0-9a-f]{64}$'
readonly release_pattern='^ghcr\.io/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$'
readonly app_image="${APP_IMAGE:?APP_IMAGE is required}"
readonly nginx_image="${NGINX_IMAGE:?NGINX_IMAGE is required}"
[[ "$app_image" =~ $release_pattern && "$nginx_image" =~ $release_pattern ]]

for repository in "${app_image%@*}" "${nginx_image%@*}"; do
  # Docker lists newest images first. Leave four releases per repository
  # alongside anything explicitly tagged or referenced by a container.
  rows="$(docker image ls --no-trunc --digests --format '{{.Digest}}\t{{.Tag}}\t{{.ID}}' "$repository")"
  declare -A seen=()
  releases=0
  removed=0
  while IFS=$'\t' read -r digest tag image_id; do
    [[ "$digest" =~ $digest_pattern && "$image_id" =~ $digest_pattern ]] || continue
    [[ -z "${seen[$digest]+recorded}" ]] || continue
    seen[$digest]=1
    releases=$((releases + 1))
    (( releases > keep_latest )) || continue
    ref="$repository@$digest"
    [[ "$tag" == '<none>' && "$ref" != "$app_image" && "$ref" != "$nginx_image" ]] || continue
    tags="$(docker image inspect -f '{{json .RepoTags}}' "$ref")"
    jq -e --arg ref "$ref" '(. // []) | all(. == $ref)' <<< "$tags" >/dev/null || continue
    consumers="$(docker container ls --all --quiet --filter "ancestor=$image_id")"
    [[ -z "$consumers" ]] || continue
    if ! timeout 5 docker buildx imagetools inspect --raw "$ref" >/dev/null 2>&1; then
      echo "Retained image with unverified registry copy: $ref" >&2
      continue
    fi
    if [[ "$mode" == --apply ]]; then
      docker image rm --no-prune "$ref"
    else
      echo "Eligible for local removal: $ref"
    fi
    removed=$((removed + 1))
    (( removed < max_removals )) || break
  done <<< "$rows"
  unset seen
done

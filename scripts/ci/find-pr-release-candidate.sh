#!/usr/bin/env bash
set -euo pipefail

temp="$(mktemp -d)"
trap 'rm -rf "$temp"' EXIT
selector=scripts/ci/pr-release-candidate.mjs

# A batched push uses the full pipeline. Only a single merge on top of before can match.
if [[ "$(git rev-parse HEAD^1)" != "$BEFORE_SHA" ]]; then
  echo 'No single PR merge on top of the previous main revision.'
  exit 0
fi
tree="$(git rev-parse HEAD^{tree})"
jq -n --arg repository "$GITHUB_REPOSITORY" --arg revision "$GITHUB_SHA" \
  --arg before "$BEFORE_SHA" --arg tree "$tree" '{repository:$repository,revision:$revision,before:$before,tree:$tree}' > "$temp/context"
gh api "repos/$GITHUB_REPOSITORY/commits/$GITHUB_SHA/pulls" > "$temp/pulls"
jq -n --slurpfile c "$temp/context" --slurpfile p "$temp/pulls" '{context:$c[0],pulls:$p[0]}' > "$temp/input"
head="$(node "$selector" pull < "$temp/input" | jq -r '.head // empty')"
if [[ -z "$head" ]]; then
  echo 'No matching merged PR from this repository.'
  exit 0
fi

gh api -X GET "repos/$GITHUB_REPOSITORY/actions/workflows/docker.yml/runs" \
  -f event=pull_request -f "head_sha=$head" > "$temp/runs"
jq --slurpfile runs "$temp/runs" '. + {runs:$runs[0].workflow_runs}' "$temp/input" > "$temp/selection"
read -r run attempt < <(node "$selector" run < "$temp/selection" | jq -r '[.run // 0, .attempt // 0]|@tsv')
if [[ "$run" == 0 ]]; then
  echo 'No successful matching PR workflow.'
  exit 0
fi

name="casn-release-$run-$attempt"
if ! gh api -X GET "repos/$GITHUB_REPOSITORY/actions/runs/$run/artifacts" -f "name=$name" \
  | jq -e --arg name "$name" 'any(.artifacts[]; .name == $name and .expired == false)' >/dev/null; then
  echo 'No retained release candidate for the selected attempt.'
  exit 0
fi
gh run download "$run" -R "$GITHUB_REPOSITORY" -n "$name" -D "$temp/manifest"
gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run/attempts/$attempt/jobs" > "$temp/jobs"
candidate="$(jq --slurpfile artifact "$temp/manifest/release.json" --slurpfile jobs "$temp/jobs" \
  '. + {artifact:$artifact[0],jobs:$jobs[0].jobs}' "$temp/selection" | node "$selector")"
if [[ "$candidate" == '{}' ]]; then
  echo 'PR release manifest does not match the main tree, base and workflow attempt.'
  exit 0
fi
jq -r 'to_entries[] | "\(.key)=\(.value)"' <<< "$candidate" >> "$GITHUB_OUTPUT"
echo "Matched PR run $run to the exact main tree $tree."

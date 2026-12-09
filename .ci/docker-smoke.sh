#!/usr/bin/env bash
set -euo pipefail

port=${SMOKE_PORT:-8080}
path=${SMOKE_PATH:-/health}
work=$(mktemp -d)
image="pipeline-smoke:${work##*/}"
image=${image,,}
container=
# Invoked by the EXIT trap.
# shellcheck disable=SC2329
cleanup() {
    local result=$?
    if [[ -n "$container" ]]; then
        if (( result != 0 )); then
            docker logs "$container" >&2 || true
        fi
        docker rm -fv "$container" >/dev/null || true
    fi
    docker image rm "$image" >/dev/null 2>&1 || true
    rmdir "$work"
}
trap cleanup EXIT

docker build --tag "$image" --file "${SMOKE_DOCKERFILE:-Dockerfile}" -- "${SMOKE_CONTEXT:-.}"
# Resolve production upstream names locally while probing the standalone Nginx endpoint.
container=$(docker create --add-host app:127.0.0.1 --add-host directus:127.0.0.1 --publish "127.0.0.1::$port" "$image")
docker start "$container" >/dev/null
address=$(docker port "$container" "$port/tcp")

for ((attempt = 0; attempt < 30; attempt++)); do
    status=$(curl --silent --max-time 2 --output /dev/null --write-out '%{http_code}' -- "http://$address$path") || status=000
    if [[ "$status" == 2[0-9][0-9] ]]; then
        printf 'Container readiness returned HTTP %s.\n' "$status"
        exit 0
    fi
    if [[ "$status" == 4[0-9][0-9] ]] || [[ "$(docker inspect --format '{{.State.Running}}' "$container")" != true ]]; then
        break
    fi
    sleep 1
done
printf 'Container readiness failed for %s (HTTP %s).\n' "$path" "$status" >&2
exit 1

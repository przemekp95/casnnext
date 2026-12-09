#!/usr/bin/env bash
set -euo pipefail

readonly expected_revision="${1:-}"
readonly mode="${2:-internal}"
readonly attempts="${HEALTH_CHECK_ATTEMPTS:-30}"
readonly interval_seconds="${HEALTH_CHECK_INTERVAL_SECONDS:-10}"

if [[ ! "$expected_revision" =~ ^[0-9a-f]{40}$ ]]; then
  echo 'Expected health check revision must be a full lowercase 40-hex Git revision.' >&2
  exit 1
fi
if [[ ! "$attempts" =~ ^[1-9][0-9]*$ ]]; then
  echo 'HEALTH_CHECK_ATTEMPTS must be a positive integer.' >&2
  exit 1
fi
if [[ ! "$interval_seconds" =~ ^[0-9]+$ ]]; then
  echo 'HEALTH_CHECK_INTERVAL_SECONDS must be a non-negative integer.' >&2
  exit 1
fi

case "$mode" in
  internal)
    probe=(docker compose --env-file .env -f docker-compose.portainer.yml exec -T app
      wget -T 10 -qO- http://127.0.0.1:3000/api/health)
    ;;
  proxy)
    probe=(docker compose --env-file .env -f docker-compose.portainer.yml exec -T nginx
      wget -T 10 -qO- http://127.0.0.1:8080/api/health)
    ;;
  slot)
    [[ "${3:-}" =~ ^casn-app-slot-[ab]$ ]] || exit 1
    probe=(docker exec "$3" curl -fsS --max-time 5 http://127.0.0.1:3000/api/health)
    ;;
  public)
    probe=(curl --fail --silent --show-error --max-time 8 --proto '=https'
      https://casn.pl/api/health)
    ;;
  *)
    echo 'Health check mode must be internal, proxy, slot or public.' >&2
    exit 1
    ;;
esac

for command_name in "${probe[0]}" jq; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "Required health check command is unavailable: $command_name" >&2
    exit 1
  fi
done

response_file="$(mktemp)"
trap 'rm -f "$response_file"' EXIT

for attempt in $(seq 1 "$attempts"); do
  : > "$response_file"
  if "${probe[@]}" > "$response_file" \
    && jq -e --arg revision "$expected_revision" '
      type == "object"
      and .status == "ready"
      and .database == "connected"
      and .revision == $revision
    ' "$response_file" >/dev/null; then
    if [[ "$mode" == 'public' ]]; then
      echo "Public production is ready at $expected_revision."
    elif [[ "$mode" == 'proxy' ]]; then
      echo "Origin proxy health check passed for $expected_revision."
    else
      echo 'Health check passed for the expected revision.'
    fi
    exit 0
  fi

  echo "Health check attempt $attempt/$attempts did not confirm the expected revision." >&2
  if (( attempt < attempts )); then
    sleep "$interval_seconds"
  fi
done

echo 'Health check failed without confirming the expected revision.' >&2
exit 1

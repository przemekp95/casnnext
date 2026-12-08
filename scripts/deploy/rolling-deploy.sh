#!/usr/bin/env bash
set -euo pipefail

readonly proxy=casn-nginx cms=casn-directus legacy=casn-app relay_network=casn-revalidation
readonly config=/etc/nginx/nginx.conf
readonly staged_config=/etc/nginx/casn-rollout.conf
readonly previous_revision="$1"
readonly compose_file=docker-compose.portainer.yml
umask 077
exec 9>.casn-rollout.lock
flock -w 5 9
work="$(mktemp -d)"
candidate_started=0 config_changed=0 cms_attached=0 legacy_stopped=0 checkout_changed=0 committed=0
image_config_container=''

reload_proxy() {
  chmod 644 "$1" &&
    docker cp "$1" "$proxy:$staged_config" &&
    docker exec "$proxy" nginx -t -c "$staged_config" &&
    docker exec "$proxy" mv "$staged_config" "$config" &&
    docker exec "$proxy" nginx -s reload
}

wait_for_drained_proxy() {
  local processes
  for _ in {1..12}; do
    processes="$(docker exec "$proxy" ps -o pid,args)" || return 1
    [[ "$processes" == *'worker process is shutting down'* ]] || return 0
    sleep 1
  done
  return 1
}

cleanup() {
  local status=$? recovered=1
  trap - EXIT HUP INT TERM
  if (( ! committed )); then
    if (( legacy_stopped )); then
      docker start "$legacy" >/dev/null || recovered=0
      for _ in {1..15}; do
        docker exec "$legacy" curl -fsS --max-time 2 http://127.0.0.1:3000/api/health >/dev/null 2>&1 && break
        sleep 1
      done
    fi
    if (( cms_attached )); then
      docker network disconnect "$relay_network" "$cms" || recovered=0
    fi
    if (( config_changed )); then
      if reload_proxy "$work/previous.conf" && HEALTH_CHECK_ATTEMPTS=8 HEALTH_CHECK_INTERVAL_SECONDS=1 "$HEALTH_VERIFIER" "$previous_revision" proxy; then
        echo 'Previous release still serves through the production listener.'
      else
        recovered=0
      fi
    fi
    if (( checkout_changed )); then
      git checkout --detach "$previous_revision" || recovered=0
      if [[ -f "$work/previous.env" ]]; then
        restore_env="$(mktemp .casn-env.XXXXXX)"
        cp "$work/previous.env" "$restore_env" && mv -f "$restore_env" .env || recovered=0
      fi
    fi
    if (( candidate_started && recovered )); then
      if (( ! config_changed )) || wait_for_drained_proxy; then
        docker rm -f "$candidate" >/dev/null || true
      else
        echo 'Retaining the inactive slot until its proxy workers finish.' >&2
      fi
    fi
    if (( ! recovered )); then
      echo 'CRITICAL: could not fully prove restoration. Candidate and previous configuration retained.' >&2
      echo "Recovery files: $work" >&2
      exit 1
    fi
  fi
  if [[ -n "$image_config_container" ]]; then
    docker rm "$image_config_container" >/dev/null || true
  fi
  rm -rf -- "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

compose_project="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$proxy")"
[[ "$compose_project" =~ ^[a-z0-9][a-z0-9_-]*$ ]]
compose=(docker compose --project-name "$compose_project" --env-file .env -f "$compose_file")
for container in "$proxy" "$cms" "$legacy"; do
  [[ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$container")" == "$compose_project" ]]
done
HEALTH_CHECK_ATTEMPTS=2 HEALTH_CHECK_INTERVAL_SECONDS=1 "$HEALTH_VERIFIER" "$previous_revision" proxy
docker cp "$proxy:$config" "$work/previous.conf"
previous_app="$(sed -n 's/^# casn-active-app: //p' "$work/previous.conf")"
case "$previous_app" in
  '') previous_app="$legacy"; candidate=casn-app-slot-a ;;
  casn-app-slot-a) candidate=casn-app-slot-b ;;
  casn-app-slot-b) candidate=casn-app-slot-a ;;
  *) echo 'Unrecognized serving application slot.' >&2; exit 1 ;;
esac

docker pull "$APP_IMAGE" & app_pull=$!
docker pull "$NGINX_IMAGE" & nginx_pull=$!
pull_status=0
wait "$app_pull" || pull_status=1
wait "$nginx_pull" || pull_status=1
(( pull_status == 0 ))
for image in "$APP_IMAGE" "$NGINX_IMAGE"; do
  [[ "$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")" == "$APP_REVISION" ]]
done
running_proxy_image="$(docker inspect -f '{{.Image}}' "$proxy")"
base_layers() { docker image inspect -f '{{json .RootFS.Layers}}' "$1" | jq -ce 'select(length > 1) | .[:-1]'; }
running_layers="$(base_layers "$running_proxy_image")"
candidate_layers="$(base_layers "$NGINX_IMAGE")"
if [[ "$running_layers" != "$candidate_layers" ]]; then
  echo 'The Nginx runtime changed. This rollout supports configuration reloads on the existing binary.' >&2
  exit 1
fi
image_config_container="$(docker create "$NGINX_IMAGE")"
docker cp "$image_config_container:$config" "$work/image.conf"
git show "$APP_REVISION:scripts/deploy/render-rollout-nginx.sh" > "$work/render.sh"
bash "$work/render.sh" "$work/image.conf" "$candidate" "$previous_revision" > "$work/candidate.conf"

if docker container inspect "$candidate" >/dev/null 2>&1; then
  if [[ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}/{{index .Config.Labels "com.docker.compose.service"}}' "$candidate")" != "$compose_project/app" ]]; then
    echo 'Inactive slot is owned by a different service.' >&2
    exit 1
  fi
  wait_for_drained_proxy
  docker rm -f "$candidate" >/dev/null
fi
candidate_started=1
"${compose[@]}" run --no-deps --detach --name "$candidate" app >/dev/null
docker update --restart unless-stopped "$candidate" >/dev/null
HEALTH_CHECK_ATTEMPTS=24 HEALTH_CHECK_INTERVAL_SECONDS=1 "$HEALTH_VERIFIER" "$APP_REVISION" slot "$candidate"

# Retain hashed assets requested by pages that were open before the switch.
asset_path="/tmp/casn-static-$previous_revision"
docker exec "$proxy" mkdir -p "$asset_path"
docker cp "$previous_app:/app/.next/static/." - | docker exec -i "$proxy" tar -xf - -C "$asset_path"

config_changed=1
reload_proxy "$work/candidate.conf"
HEALTH_CHECK_ATTEMPTS=8 HEALTH_CHECK_INTERVAL_SECONDS=1 "$HEALTH_VERIFIER" "$APP_REVISION" proxy

if [[ "$previous_app" == "$legacy" ]]; then
  # Directus uses app:3000. Add a private network so this name can live on
  # the existing Nginx without disconnecting any serving container.
  if ! docker network inspect "$relay_network" >/dev/null 2>&1; then
    docker network create --internal "$relay_network" >/dev/null
  fi
  [[ "$(docker network inspect -f '{{.Internal}}/{{.Driver}}' "$relay_network")" == true/bridge ]]
  attached() {
    [[ "$(docker inspect -f '{{with index .NetworkSettings.Networks "casn-revalidation"}}{{.NetworkID}}{{end}}' "$1")" != '' ]]
  }
  if ! attached "$proxy"; then
    docker network connect --alias app "$relay_network" "$proxy"
  fi
  if ! attached "$cms"; then
    cms_attached=1
    docker network connect "$relay_network" "$cms"
  fi
  wait_for_drained_proxy
  legacy_stopped=1
  docker stop -t 10 "$legacy" >/dev/null
fi

for attempt in {1..5}; do
  relay_health="$(docker exec "$cms" node -e 'fetch("http://app:3000/api/health", {signal: AbortSignal.timeout(2500)}).then(r => r.text()).then(console.log).catch(() => process.exit(1))')" || relay_health=''
  if jq -e --arg rev "$APP_REVISION" '.revision == $rev and .status == "ready" and .database == "connected"' <<< "$relay_health" >/dev/null; then
    break
  fi
  [[ "$attempt" != 5 ]] || exit 1
  sleep 1
done
echo 'Directus private revalidation route reaches the active revision.'
docker exec "$cms" node -e 'fetch("http://app:3000/api/revalidate", {method:"POST",signal:AbortSignal.timeout(2500)}).then(r => {if(r.status !== 401) process.exitCode = 1}).catch(() => process.exit(1))'

cp -- .env "$work/previous.env"
checkout_changed=1
git checkout --detach "$APP_REVISION"
scripts/deploy/write-artifact-env.sh .env
committed=1
older_assets="$(sed -nE 's|^            root /tmp/(casn-static-[0-9a-f]{40})/;$|\1|p' "$work/previous.conf")"
docker exec "$proxy" sh -c '
  for directory in /tmp/casn-static-*; do
    [ -d "$directory" ] || continue
    name=${directory##*/}
    [ "$name" != "$1" ] && [ "$name" != "$2" ] || continue
    printf "%s\n" "$name" | grep -Eq "^casn-static-[0-9a-f]{40}$" || continue
    rm -rf -- "$directory"
  done
' sh "${asset_path##*/}" "$older_assets" || echo 'Old static cache cleanup can be retried on the next release.' >&2
echo "Immutable deployment is healthy at revision $APP_REVISION. The Nginx listener stayed in place."

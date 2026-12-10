#!/usr/bin/env bash
set -euo pipefail

fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
export FIXTURE="$fixture"
export APP_IMAGE="ghcr.io/test/casn@sha256:$(printf '%064x' 8)"
export NGINX_IMAGE="ghcr.io/test/nginx@sha256:$(printf '%064x' 9)"
cat > "$fixture/docker" <<'DOCKER'
#!/usr/bin/env bash
set -euo pipefail
suffix() { printf '%d' "0x${1: -2}"; }
case "$1 $2" in
  'image ls')
    [[ "${*: -1}" == ghcr.io/test/casn ]] || exit 0
    for id in 8 7 6 5 4 3 2 1; do
      printf 'sha256:%064x\t<none>\tsha256:%064x\n' "$id" "$id"
    done
    ;;
  'container ls')
    if [[ "$(suffix "${*: -1}")" == 4 ]]; then echo in-use; fi
    ;;
  'image inspect')
    if [[ "$(suffix "${*: -1}")" == 3 ]]; then echo '["ghcr.io/test/casn:manual"]'; else echo '[]'; fi
    ;;
  'buildx imagetools')
    [[ "$(suffix "${*: -1}")" != 2 ]]
    ;;
  'image rm') suffix "${*: -1}" >> "$FIXTURE/removed";;
  *) exit 99;;
esac
DOCKER
chmod +x "$fixture/docker"
export PATH="$fixture:$PATH"
: > "$fixture/removed"
bash scripts/deploy/retain-release-images.sh
[[ ! -s "$fixture/removed" ]]
bash scripts/deploy/retain-release-images.sh --apply
[[ "$(cat "$fixture/removed")" == 1 ]]
echo 'CASN image retention preserves recent, used, tagged and unavailable images.'

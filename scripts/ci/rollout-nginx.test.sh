#!/usr/bin/env bash
set -euo pipefail
config="$(bash scripts/deploy/render-rollout-nginx.sh nginx.conf casn-app-slot-a 0123456789abcdef0123456789abcdef01234567)"
grep -Fq 'server casn-app-slot-a:3000;' <<< "$config"
grep -Fq '# casn-active-app: casn-app-slot-a' <<< "$config"
grep -Fq 'location = /api/revalidate' <<< "$config"
grep -Fq 'listen 3000;' <<< "$config"
grep -Fq '/tmp/casn-static-0123456789abcdef0123456789abcdef01234567/' <<< "$config"
grep -Fq 'server directus:8055;' <<< "$config"
grep -Fq 'proxy_pass http://nginx:3000;' scripts/deploy/revalidation-nginx.conf
grep -Fq 'location = /api/revalidate' scripts/deploy/revalidation-nginx.conf
if bash scripts/deploy/render-rollout-nginx.sh nginx.conf 'wrong; # injected' 0123456789abcdef0123456789abcdef01234567; then
  exit 1
fi
if bash scripts/deploy/render-rollout-nginx.sh /dev/null casn-app-slot-a 0123456789abcdef0123456789abcdef01234567; then
  exit 1
fi

# Exercise the real preflight and stop at the first pull, before any mutation.
rollout="$PWD/scripts/deploy/rolling-deploy.sh"
sandbox="$(mktemp -d)"
trap 'rm -rf "$sandbox"' EXIT
cd "$sandbox"
docker() {
  case "$1" in
    inspect)
      case "$3" in
        *NetworkMode*) echo casn_net ;;
        *NetworkSettings*) echo '{"casn_net":{"IPAddress":"10.0.0.1"}}' ;;
        *)
          case "$4" in
            casn-nginx|casn-directus) echo casn ;;
            "$serving") echo "$owner" ;;
            *) return 1 ;;
          esac ;;
      esac ;;
    cp)
      [[ "$2" == casn-nginx:/etc/nginx/nginx.conf ]] || return 1
      if [[ "$serving" == casn-app ]]; then
        echo 'server app:3000;' > "$3"
      else
        echo "# casn-active-app: $serving" > "$3"
      fi ;;
    pull) touch pulled; return 1 ;;
    *) return 1 ;;
  esac
}
export -f docker
export HEALTH_VERIFIER=/bin/true APP_IMAGE=app NGINX_IMAGE=nginx
export serving owner
for serving in casn-app-slot-b casn-app-slot-a casn-app; do
  for owner in casn/app foreign/app casn/other; do
    rm -f pulled
    if bash "$rollout" 0123456789abcdef0123456789abcdef01234567; then exit 1; fi
    if [[ "$owner" == casn/app ]]; then
      test -f pulled
    else
      test ! -f pulled
    fi
  done
done

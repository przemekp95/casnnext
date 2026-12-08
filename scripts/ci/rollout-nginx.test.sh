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

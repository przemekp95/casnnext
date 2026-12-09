#!/usr/bin/env bash
set -euo pipefail

config="$1"
app="$2"
previous_revision="$3"
[[ "$app" =~ ^casn-app-slot-[ab]$ && "$previous_revision" =~ ^[0-9a-f]{40}$ ]] || exit 1

awk -v app="$app" -v revision="$previous_revision" '
  /^pid / {
    print "# casn-active-app: " app
  }
  /^        server app:3000;$/ {
    app_routes++
    print "        server " app ":3000;"
    next
  }
  /^    server \{$/ {
    servers++
    print "    server {"
    print "        listen 3000;"
    print "        server_name _;"
    print "        location = /api/revalidate { proxy_pass http://nextjs; }"
    print "        location = /api/health { proxy_pass http://nextjs; }"
    print "        location / { return 404; }"
    print "    }"
  }
  /^        location \/ \{$/ {
    public_routes++
    print "        location ^~ /_next/static/ {"
    print "            proxy_pass http://nextjs;"
    print "            proxy_set_header Host $http_host;"
    print "            proxy_intercept_errors on;"
    print "            error_page 404 = @previous_static;"
    print "        }"
    print "        location @previous_static {"
    print "            rewrite ^/_next/static/(.*)$ /$1 break;"
    print "            root /tmp/casn-static-" revision "/;"
    print "            expires 1y;"
    print "        }"
  }
  { print }
  END { if (app_routes != 1 || servers != 1 || public_routes != 1) exit 1 }
' "$config"

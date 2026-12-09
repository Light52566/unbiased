#!/usr/bin/env bash
# Checks that infra/prod/Caddyfile passes the visitor's IP to the API (issue #157).
#
# Runs the real Caddyfile in caddy:2 with a stub API that echoes the X-Forwarded-For it
# receives, then plays both tunnels:
#   - cloudflared: a container on the same network calls http://caddy:80 with CF-Connecting-IP;
#   - Tailscale Funnel: the host calls 127.0.0.1:<port> with the visitor last in X-Forwarded-For.
# For each it checks that two visitors reach the API as two addresses, and that a visitor
# cannot pick the address by sending X-Forwarded-For or CF-Connecting-IP itself.
#
# Usage: infra/prod/check-client-ip.sh   (needs Docker; PORT overrides the host port, 18080)
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
port=${PORT:-18080}
name=unbiased-ipcheck-$$
stub_dir=$(mktemp -d)

cleanup() {
  docker rm -f "$name-caddy" "$name-stub" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
  rm -rf "$stub_dir"
}
trap cleanup EXIT

# Stub upstreams: api:3000 echoes X-Forwarded-For, web:8081 answers "web".
cat >"$stub_dir/Caddyfile" <<'EOF'
:3000 {
	respond "{header.X-Forwarded-For}"
}
:8081 {
	respond "web"
}
EOF

docker network create "$name" >/dev/null
docker run -d --name "$name-stub" --network "$name" --network-alias api --network-alias web \
  -v "$stub_dir/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2 >/dev/null
docker run -d --name "$name-caddy" --network "$name" --network-alias caddy \
  -p "127.0.0.1:$port:8080" -v "$here/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2 >/dev/null

# Via Cloudflare Tunnel: request from another container on the compose network to caddy:80.
cf() { docker run --rm --network "$name" curlimages/curl -fsS "$@" http://caddy:80/api/who; }
# Via Tailscale Funnel: request from the host to the published port.
ts() { curl -fsS "$@" "http://127.0.0.1:$port/api/who"; }

for _ in $(seq 1 30); do
  ts -o /dev/null 2>/dev/null && break
  sleep 1
done

failed=0
check() { # description expected actual
  if [ "$2" = "$3" ]; then
    echo "ok   $1"
  else
    echo "FAIL $1: expected '$2', got '$3'"
    failed=1
  fi
}

check "cloudflare: visitor A" 203.0.113.1 "$(cf -H 'CF-Connecting-IP: 203.0.113.1')"
check "cloudflare: visitor B" 203.0.113.2 "$(cf -H 'CF-Connecting-IP: 203.0.113.2')"
check "cloudflare: X-Forwarded-For from the visitor is ignored" 203.0.113.1 \
  "$(cf -H 'CF-Connecting-IP: 203.0.113.1' -H 'X-Forwarded-For: 6.6.6.6')"

# tailscaled puts the visitor's address last; anything before it came from the visitor.
check "tailscale: visitor A" 198.51.100.1 "$(ts -H 'X-Forwarded-For: 198.51.100.1')"
check "tailscale: visitor B" 198.51.100.2 "$(ts -H 'X-Forwarded-For: 198.51.100.2')"
check "tailscale: prepended X-Forwarded-For is ignored" 198.51.100.1 \
  "$(ts -H 'X-Forwarded-For: 6.6.6.6, 198.51.100.1')"
check "tailscale: CF-Connecting-IP is ignored" 198.51.100.1 \
  "$(ts -H 'CF-Connecting-IP: 6.6.6.6' -H 'X-Forwarded-For: 198.51.100.1')"

check "web app still served" web "$(curl -fsS "http://127.0.0.1:$port/")"

exit "$failed"

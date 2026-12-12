#!/usr/bin/env bash
# Tests for infra/prod/set-deploy-env.sh. With Docker Compose installed it also checks that
# a plain `docker compose config` picks up the deployed tag (#582).
# Run: bash infra/prod/set-deploy-env.test.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
script="$here/set-deploy-env.sh"

fail=0
check() { # <name> <condition...>
  local name="$1"; shift
  if "$@"; then echo "ok   $name"; else echo "FAIL $name"; fail=1; fi
}
count() { grep -c -- "$1" "$tmp/.env" || true; }

# The user's file, with no newline at the end.
printf 'COMPOSE_PROFILES=tunnel\n# a comment\nPOSTGRES_PASSWORD=secret\nANTHROPIC_API_KEY=sk-x' >"$tmp/.env"
chmod 600 "$tmp/.env"

bash "$script" "$tmp" light52566 abc123
check "keeps the user's keys" grep -qx 'ANTHROPIC_API_KEY=sk-x' "$tmp/.env"
check "keeps comments and order" diff <(head -4 "$tmp/.env") <(printf 'COMPOSE_PROFILES=tunnel\n# a comment\nPOSTGRES_PASSWORD=secret\nANTHROPIC_API_KEY=sk-x\n')
check "writes the tag" grep -qx 'IMAGE_TAG=abc123' "$tmp/.env"
check "writes the owner" grep -qx 'IMAGE_OWNER=light52566' "$tmp/.env"
check "keeps the file mode" [ "$(stat -c %a "$tmp/.env")" = 600 ]

bash "$script" "$tmp" light52566 def456
check "a second deploy replaces the block" [ "$(count 'IMAGE_TAG=')" = 1 ]
check "with the new tag" grep -qx 'IMAGE_TAG=def456' "$tmp/.env"
check "and keeps the user's keys once" [ "$(count 'POSTGRES_PASSWORD=')" = 1 ]
check "leaves no temp files" [ "$(find "$tmp" -name '.env.*' | wc -l)" = 0 ]

before=$(cat "$tmp/.env")
check "rejects an unsafe tag" bash -c '! bash "$0" "$1" o "x;rm" 2>/dev/null' "$script" "$tmp"
check "and leaves .env alone" [ "$before" = "$(cat "$tmp/.env")" ]
check "fails without .env" bash -c '! bash "$0" "$1" o t 2>/dev/null' "$script" "$tmp/nope"

if docker compose version >/dev/null 2>&1; then
  cp "$here/compose.yml" "$tmp/"
  images=$(cd "$tmp" && env -u IMAGE_TAG -u IMAGE_OWNER docker compose config --images)
  check "plain docker compose uses the deployed tag" grep -q 'unbiased-api:def456' <<<"$images"
  check "and never :main" bash -c '! grep -q ":main" <<<"$0"' "$images"
else
  echo "skip docker compose check (no docker compose)"
fi

exit "$fail"

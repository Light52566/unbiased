#!/usr/bin/env bash
# Tests for infra/prod/backup.sh with stand-ins for docker, curl and the clock (no Docker needed).
# Run: bash infra/prod/backup.test.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/stack/backups"
cp "$here/backup.sh" "$tmp/stack/"
cd "$tmp/stack"
real_date=$(command -v date)

cat >"$tmp/bin/docker" <<EOF
#!/usr/bin/env bash
echo run >>"$tmp/dumps"
[ ! -f "$tmp/db-down" ] || exit 1
echo '-- PostgreSQL database dump complete'
EOF
cat >"$tmp/bin/curl" <<EOF
#!/usr/bin/env bash
[ ! -f "$tmp/net-down" ] || exit 1
printf '%s\n' "\$@" >>"$tmp/sent"; cat >>"$tmp/sent"
EOF
cat >"$tmp/bin/date" <<EOF
#!/usr/bin/env bash
if [ "\$*" = +%H%M ]; then cat "$tmp/clock"; else exec $real_date "\$@"; fi
EOF
chmod +x "$tmp/bin/"*
export PATH="$tmp/bin:$PATH"

today="backups/unbiased-$("$real_date" +%F).sql.gz"
fail=0
check() { # <name> <condition...>
  local name="$1"; shift
  if "$@"; then echo "ok   $name"; else echo "FAIL $name"; fail=1; fi
}
reset() { # <hours since the newest backup> <clock>
  rm -f backups/* backups/.warned "$tmp"/{dumps,sent,db-down,net-down}
  touch -d "$1 hours ago" backups/unbiased-2020-01-01.sql.gz
  echo "$2" >"$tmp/clock"
}
due() { rc=0; ./backup.sh --if-due >"$tmp/out" 2>&1 || rc=$?; }
lines() { if [ -f "$1" ]; then grep -c -- "$2" "$1" || true; else echo 0; fi; }
printf 'BACKUP_REMOTE=\nSENTRY_DSN=https://abc123@o1.ingest.de.sentry.io/42\nSENTRY_ENVIRONMENT=beta\n' >.env

reset 24 0329; due
check "before 03:30 it waits" [ ! -f "$today" ]
echo 0330 >"$tmp/clock"; due
check "at 03:30 it makes the backup" [ -f "$today" ]
due
check "and only once that day" [ "$(lines "$tmp/dumps" run)" = 1 ]

reset 90 1900; due
check "a missed night is caught up later in the day" [ -f "$today" ]
check "without a warning" [ "$(lines "$tmp/out" WARNING)$(lines "$tmp/sent" .)" = 00 ]
reset 90 0100; due
check "after a long gap it does not wait for 03:30" [ -f "$today" ]

reset 30 1200; touch "$tmp/db-down"; due
check "a failed backup exits with an error" [ "$rc" != 0 ]
check "but does not warn within 36 hours" [ "$(lines "$tmp/out" WARNING)$(lines "$tmp/sent" .)" = 00 ]

reset 40 1200; touch "$tmp/db-down" "$tmp/net-down"; due
check "past 36 hours a failed backup warns in the log" [ "$(lines "$tmp/out" WARNING)" = 1 ]
rm "$tmp/net-down"; due
check "a warning Sentry did not get is sent again" grep -qx 'https://o1.ingest.de.sentry.io/api/42/envelope/' "$tmp/sent"
check "as valid JSON with the newest backup's name" python3 -c '
import json, sys
event = json.loads(open(sys.argv[1]).read().splitlines()[-1])
assert event["fingerprint"][1] == "unbiased-2020-01-01.sql.gz" and event["level"] == "error"' "$tmp/sent"
due
check "and then once a day" [ "$(lines "$tmp/sent" stale-backup)" = 1 ]

reset 40 1200; touch "$tmp/db-down"; echo 'BACKUP_REMOTE=' >.env; due
check "without SENTRY_DSN it still warns in the log" [ "$(lines "$tmp/out" WARNING)" = 1 ]

reset 5 0100; ./backup.sh >/dev/null
check "without --if-due it always makes one" [ -f "$today" ]
check "an unknown option is refused" bash -c '! ./backup.sh --nope 2>/dev/null'

exit "$fail"

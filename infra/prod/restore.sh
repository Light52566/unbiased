#!/usr/bin/env bash
# Restore the beta database from a backup made by backup.sh. Run from the stack folder:
#   cd ~/unbiased-beta
#   ./restore.sh --check backups/unbiased-2026-12-15.sql.gz   # drill: live data untouched
#   ./restore.sh backups/unbiased-2026-12-15.sql.gz           # real restore
#
# Both load the backup into a scratch database first and stop on the first SQL error, so a
# broken or truncated file never touches the live database.
#   --check  prints the row count of every table in the backup next to the live one, then
#            drops the scratch database. The app keeps running. Record the result in
#            the drill log in docs/runbooks/database-restore.md.
#   (none)   stops the API, worker and job runner, keeps the live database as
#            unbiased_before_<timestamp> (drop it once the restore looks right), puts the
#            restored one in its place and starts the services again. If the swap fails
#            partway, it puts the live database back and starts the services anyway.
# Runbook: docs/runbooks/database-restore.md.
#
# PSQL and COMPOSE override how Postgres and the stack are reached (tests).
set -euo pipefail
cd "$(dirname "$0")"

usage() { echo "usage: $0 [--check] <backup.sql.gz>" >&2; exit 2; }
check=0
if [ "${1:-}" = "--check" ]; then check=1; shift; fi
[ $# -eq 1 ] || usage
file="$1"
[ -f "$file" ] || { echo "no such file: $file" >&2; exit 1; }
gzip -t "$file" || { echo "$file is not a complete gzip file" >&2; exit 1; }
# pg_dump writes this trailer last. Without it the dump was cut, maybe at a statement boundary
# that would load without an error.
gunzip -c "$file" | tail -n 5 | grep -F 'PostgreSQL database dump complete' >/dev/null ||
  { echo "$file does not end with 'PostgreSQL database dump complete': it was cut short" >&2; exit 1; }

read -r -a psql <<<"${PSQL:-docker compose exec -T postgres psql -U unbiased}"
read -r -a compose <<<"${COMPOSE:-docker compose}"
db=unbiased
scratch=unbiased_restore
q() { "${psql[@]}" -X -q -v ON_ERROR_STOP=1 "$@"; }

# Row count of every table, as "table<TAB>rows" lines, sorted bytewise (what `join` needs).
counts() {
  q -d "$1" -At -F $'\t' -c "
    SELECT table_name,
           (xpath('/row/c/text()', query_to_xml(
              format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name),
              false, true, '')))[1]::text
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    ORDER BY 1" | LC_ALL=C sort
}

echo "loading $file into a scratch database ($scratch)"
q -d postgres -c "SET client_min_messages TO warning" \
  -c "DROP DATABASE IF EXISTS $scratch WITH (FORCE)" -c "CREATE DATABASE $scratch"
cleanup() { q -d postgres -c "DROP DATABASE IF EXISTS $scratch WITH (FORCE)" >/dev/null || true; }
trap cleanup EXIT
started=$(date +%s)
gunzip -c "$file" | q -d "$scratch" >/dev/null
echo "loaded in $(($(date +%s) - started)) s"

tables=$(counts "$scratch")
[ -n "$tables" ] || { echo "the backup has no tables" >&2; exit 1; }

if [ "$check" = 1 ]; then
  live=$(counts "$db" || true)
  printf '%-32s %12s %12s\n' table backup live
  LC_ALL=C join -t $'\t' -a 1 -e - -o 0,1.2,2.2 <(echo "$tables") <(echo "$live") |
    while IFS=$'\t' read -r t b l; do printf '%-32s %12s %12s\n' "$t" "$b" "$l"; done
  echo "check passed: the backup restores cleanly (scratch database dropped, live data untouched)"
  exit 0
fi

keep="unbiased_before_$(date +%Y%m%d_%H%M%S)"
# If anything fails from here until the swap is done, put the old database back under its
# name (if it was already renamed), start the services again and drop the scratch database.
swap_failed() {
  echo "restore failed: starting api, worker and jobs again on the old database" >&2
  if [ "$(q -d postgres -At -c "SELECT count(*) FROM pg_database WHERE datname = '$db'")" = 0 ]; then
    q -d postgres -c "ALTER DATABASE $keep RENAME TO $db" || true
  fi
  "${compose[@]}" start api worker jobs || true
  cleanup
}
trap swap_failed EXIT
echo "stopping api, worker and jobs"
"${compose[@]}" stop api worker jobs
echo "keeping the live database as $keep"
q -d postgres -At \
  -c "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = '$db'" \
  -c "ALTER DATABASE $db RENAME TO $keep" >/dev/null
q -d postgres -c "ALTER DATABASE $scratch RENAME TO $db"
trap - EXIT
echo "starting api, worker and jobs"
"${compose[@]}" start api worker jobs
printf '%s\n' "$tables" | awk -F '\t' '{ printf "%-32s %12s\n", $1, $2 }'
echo "restored $file. The old database is kept; once the app looks right, drop it with:"
echo "  docker compose exec postgres dropdb -U unbiased $keep"

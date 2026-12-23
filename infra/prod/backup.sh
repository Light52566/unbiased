#!/usr/bin/env bash
# Nightly database backup for the home beta. Run from the stack folder:
#   cd ~/unbiased-beta && ./backup.sh
# Writes backups/unbiased-YYYY-MM-DD.sql.gz, keeps the newest 14, and copies the
# folder off the PC with rclone when BACKUP_REMOTE is set in .env (a dead disk or a
# stolen PC must not take the beta's data with it).
#
#   ./backup.sh --if-due   # what cron runs, every hour
# makes today's backup once it is 03:30 or later and does nothing when it already exists, so
# a night the PC was off is caught up within an hour of it starting again. With no backup
# from the last 36 hours it does not wait for 03:30, and if that backup fails too it warns:
# in the log every time, and once a day in Sentry when SENTRY_DSN is set in .env (#840).
set -euo pipefail
cd "$(dirname "$0")"
setting() { grep -E "^$1=" .env | tail -n 1 | cut -d= -f2- | tr -d "\r\"'" || true; }
BACKUP_REMOTE=$(setting BACKUP_REMOTE)
mkdir -p backups

STALE_MINUTES=$((36 * 60))
recent_backup() { [ -n "$(find backups -name 'unbiased-*.sql.gz' -mmin "-$STALE_MINUTES")" ]; }

# Sends one error event to Sentry. No data leaves the PC except the name of the newest backup.
warn_sentry() { # <newest backup>
  local dsn re key host project env id
  dsn=$(setting SENTRY_DSN)
  re='^https://([0-9A-Za-z]+)@([^/]+)/([0-9]+)$'
  [[ "$dsn" =~ $re ]] || { echo "SENTRY_DSN is not set, so this warning is only in the log" >&2; return 1; }
  key=${BASH_REMATCH[1]} host=${BASH_REMATCH[2]} project=${BASH_REMATCH[3]}
  env=$(setting SENTRY_ENVIRONMENT)
  id=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  # The newest backup is in the fingerprint, so each new gap is a new Sentry issue.
  printf '%s\n' "{\"event_id\":\"$id\"}" '{"type":"event"}' \
    "{\"event_id\":\"$id\",\"timestamp\":$(date +%s),\"platform\":\"other\",\"level\":\"error\",\"environment\":\"${env:-beta}\",\"tags\":{\"service\":\"backup\"},\"fingerprint\":[\"stale-backup\",\"$1\"],\"message\":\"No database backup in the last 36 hours, and the latest attempt failed. Newest: $1\"}" |
    curl -fsS -m 20 -o /dev/null -H 'Content-Type: application/x-sentry-envelope' \
      -H "X-Sentry-Auth: Sentry sentry_version=7, sentry_client=unbiased-backup/1, sentry_key=$key" \
      --data-binary @- "https://$host/api/$project/envelope/"
}

case "${1:-}" in
  "") ;;
  --if-due)
    today=$(date +%F)
    [ ! -f "backups/unbiased-$today.sql.gz" ] || exit 0
    if [ "$(date +%H%M)" -lt 0330 ] && recent_backup; then exit 0; fi
    rc=0
    "./$(basename "$0")" || rc=$?
    if ! recent_backup; then
      newest=$(find backups -name 'unbiased-*.sql.gz' | sort | tail -n 1)
      newest=$(basename "${newest:-none}")
      echo "WARNING $(date '+%F %T'): no backup in the last 36 hours, and this attempt failed. Newest: $newest" >&2
      # Once a day is enough, but a warning that did not get out is tried again next hour.
      if [ "$(cat backups/.warned 2>/dev/null || true)" != "$today" ] && warn_sentry "$newest"; then
        echo "$today" >backups/.warned
      fi
    fi
    exit "$rc" ;;
  *) echo "usage: $0 [--if-due]" >&2; exit 2 ;;
esac

file="backups/unbiased-$(date +%F).sql.gz"
trap 'rm -f "$file.tmp"' EXIT
docker compose exec -T postgres pg_dump -U unbiased --no-owner unbiased | gzip > "$file.tmp"
gzip -t "$file.tmp"  # never replace a good backup with a broken one
# ... nor with one cut short (possibly at a statement boundary): pg_dump writes this line last.
gunzip -c "$file.tmp" | tail -n 5 | grep -F 'PostgreSQL database dump complete' >/dev/null ||
  { echo "pg_dump output does not end with 'PostgreSQL database dump complete'" >&2; exit 1; }
mv "$file.tmp" "$file"
ls -1t backups/unbiased-*.sql.gz | tail -n +15 | xargs -r rm --

if [ -n "$BACKUP_REMOTE" ]; then
  rclone copy backups "$BACKUP_REMOTE" --include 'unbiased-*.sql.gz'
  echo "backed up $file and copied to $BACKUP_REMOTE"
else
  echo "backed up $file (local only; set BACKUP_REMOTE in .env to copy it off the PC)"
fi

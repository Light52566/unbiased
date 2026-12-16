#!/usr/bin/env bash
# Nightly database backup for the home beta. Run from the stack folder:
#   cd ~/unbiased-beta && ./backup.sh
# Writes backups/unbiased-YYYY-MM-DD.sql.gz, keeps the newest 14, and copies the
# folder off the PC with rclone when BACKUP_REMOTE is set in .env (a dead disk or a
# stolen PC must not take the beta's data with it).
set -euo pipefail
cd "$(dirname "$0")"
BACKUP_REMOTE=$(grep -E '^BACKUP_REMOTE=' .env | cut -d= -f2- || true)

mkdir -p backups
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

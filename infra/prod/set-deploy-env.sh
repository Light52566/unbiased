#!/usr/bin/env bash
# Records the deployed build in a managed block at the end of BETA_DIR/.env, so a plain
# `docker compose up -d` in BETA_DIR keeps running it (Compose reads .env for ${IMAGE_TAG}).
# Every line outside the block is kept as it is. Called by .github/workflows/deploy.yml.
#
# Usage: infra/prod/set-deploy-env.sh <stack-dir> <image-owner> <image-tag>
set -euo pipefail
[ $# -eq 3 ] || { echo "usage: $0 <stack-dir> <image-owner> <image-tag>" >&2; exit 2; }
dir="$1" owner="$2" tag="$3"
case "$owner$tag" in
  *[!A-Za-z0-9._-]*|'') echo "$0: owner and tag must be letters, digits, '.', '_' or '-'" >&2; exit 2 ;;
esac
env="$dir/.env"
[ -f "$env" ] || { echo "$0: $env is missing" >&2; exit 1; }

begin='# >>> deployed build (managed by deploy.yml; edits here are overwritten) >>>'
end='# <<< deployed build <<<'

tmp=$(mktemp "$dir/.env.XXXXXX")
trap 'rm -f "$tmp"' EXIT
chmod --reference="$env" "$tmp" 2>/dev/null || chmod 600 "$tmp"
{
  # Everything except an old managed block (awk also ends a last line that had no newline).
  awk -v b="$begin" -v e="$end" '$0 == b { skip = 1; next } skip && $0 == e { skip = 0; next } !skip' "$env"
  printf '%s\nIMAGE_OWNER=%s\nIMAGE_TAG=%s\n%s\n' "$begin" "$owner" "$tag" "$end"
} >"$tmp"
mv "$tmp" "$env"
trap - EXIT

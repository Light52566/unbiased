#!/usr/bin/env bash
# Tests for scripts/board.sh with a fake `gh` on PATH: no network, no token.
# Run: bash scripts/board.test.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
export LOG="$tmp/gh.log" PATH="$tmp/bin:$PATH" PROJECT_NUMBER=1 PROJECT_OWNER=acme
unset BOARD_CACHE
mkdir "$tmp/bin"
# The fake prints what the real gh would print after --jq, picked by the request.
cat >"$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
args="$*"; printf '%s\n' "${args//$'\n'/ }" >>"$LOG"  # one line per call
case "$*" in
  *repositoryOwner*) echo '{"id":"P1","fields":[{"id":"F1","name":"Status","options":[{"id":"O1","name":"Done"},{"id":"O2","name":"Backlog"}]}]}' ;;
  *addProjectV2ItemById*) echo ITEM1 ;;
  *"items(first"*)
    if [[ "$*" != *"cursor="* ]]; then
      echo '{"pageInfo":{"hasNextPage":true,"endCursor":"C1"},"nodes":[
        {"id":"I1","isArchived":false,"content":{"state":"CLOSED"}},
        {"id":"I2","isArchived":false,"content":{"state":"OPEN"}},
        {"id":"I3","isArchived":true,"content":{"state":"MERGED"}},
        {"id":"I5","isArchived":false,"content":{}}]}'
    else
      echo '{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[
        {"id":"I4","isArchived":false,"content":{"state":"MERGED"}}]}'
    fi ;;
  "api repos/"*) echo NODE1 ;;
  *) echo '{}' ;;
esac
GH
chmod +x "$tmp/bin/gh"

fail=0
check() { # <name> <condition...>
  local name="$1"; shift
  if "$@"; then echo "ok   $name"; else echo "FAIL $name"; fail=1; fi
}
# shellcheck disable=SC2329  # called through check
logged() { grep -q -- "$1" "$LOG"; }
# shellcheck disable=SC2329  # called through check
absent() { ! grep -q "$@"; }
count() { grep -c -- "$1" "$LOG" || true; }
url=https://github.com/acme/repo/issues/7

: >"$LOG"; bash "$here/board.sh" archive "$url"
check "archive archives the card it looked up" logged 'item=ITEM1.*archiveProjectV2Item'
check "archive does not unarchive" test "$(count unarchiveProjectV2Item)" = 0

: >"$LOG"; bash "$here/board.sh" restore "$url" Backlog
check "restore unarchives the card" logged 'item=ITEM1.*unarchiveProjectV2Item'
check "restore sets the status" logged 'option=O2.*updateProjectV2ItemFieldValue'

: >"$LOG"; out=$(bash "$here/board.sh" prune)
check "prune archives the closed issue" logged 'item=I1 .*archiveProjectV2Item'
check "prune archives the merged PR on page 2" logged 'item=I4 .*archiveProjectV2Item'
check "prune follows the cursor" logged 'cursor=C1 '
check "prune sends no empty cursor" test "$(count 'cursor= ')" = 0
check "prune leaves open, archived and draft cards" test "$(count 'archiveProjectV2Item(input')" = 2
check "prune reports the count" test "$out" = "archived 2 closed cards"

: >"$LOG"
sync="$here/../.github/workflows/project-board.yml"
check "board sync never sets a Done status" absent -E 'board.sh set [^|]*Done' "$sync"
check "board sync archives closed issues" grep -q 'closed) *./scripts/board.sh archive' "$sync"
check "setup creates no Done column" absent 'name: "Done"' "$here/setup-project-board.sh"

if bash "$here/board.sh" nope >/dev/null; then echo "FAIL an unknown command fails"; fail=1; else echo "ok   an unknown command fails"; fi

exit "$fail"

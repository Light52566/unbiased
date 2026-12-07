#!/usr/bin/env bash
# Small helper around `gh project` for the Unbiased kanban board.
#
#   scripts/board.sh add <issue-or-pr-url>             add to the board (Status unchanged)
#   scripts/board.sh set <issue-or-pr-url> <Status>    add if needed, then set Status
#   scripts/board.sh field <issue-or-pr-url> <Field> <Option>   set any single-select field
#
# Env: PROJECT_OWNER (default: repo owner), PROJECT_NUMBER (required),
#      GH_TOKEN with `project` scope (classic PAT) when run in Actions.
set -euo pipefail

OWNER="${PROJECT_OWNER:-Light52566}"
NUMBER="${PROJECT_NUMBER:?set PROJECT_NUMBER to the board number from its URL}"

# Cached between calls in one process: set BOARD_PROJECT_ID / BOARD_FIELDS_JSON to skip lookups.
project_id() {
  [ -n "${BOARD_PROJECT_ID:-}" ] || BOARD_PROJECT_ID=$(gh project view "$NUMBER" --owner "$OWNER" --format json --jq .id)
  echo "$BOARD_PROJECT_ID"
}

fields_json() {
  [ -n "${BOARD_FIELDS_JSON:-}" ] || BOARD_FIELDS_JSON=$(gh project field-list "$NUMBER" --owner "$OWNER" --format json)
  echo "$BOARD_FIELDS_JSON"
}

item_id() { # add is idempotent and returns the existing item's id
  gh project item-add "$NUMBER" --owner "$OWNER" --url "$1" --format json --jq .id
}

set_field() { # <item-id> <field-name> <option-name>
  local fields field_id option_id
  fields=$(fields_json)
  field_id=$(jq -r --arg f "$2" '.fields[] | select(.name==$f) | .id' <<<"$fields")
  option_id=$(jq -r --arg f "$2" --arg o "$3" '.fields[] | select(.name==$f) | .options[]? | select(.name==$o) | .id' <<<"$fields")
  if [ -z "$field_id" ] || [ -z "$option_id" ]; then
    echo "board.sh: no field '$2' with option '$3'" >&2; exit 1
  fi
  gh project item-edit --id "$1" --project-id "$(project_id)" \
    --field-id "$field_id" --single-select-option-id "$option_id" >/dev/null
}

cmd="${1:-}"; shift || true
case "$cmd" in
  add)   item_id "$1" >/dev/null ;;
  set)   set_field "$(item_id "$1")" Status "$2" ;;
  setid) set_field "$1" "$2" "$3" ;;   # <item-id> <Field> <Option>: no lookups
  field) set_field "$(item_id "$1")" "$2" "$3" ;;
  *) sed -n '2,10p' "$0"; exit 1 ;;
esac

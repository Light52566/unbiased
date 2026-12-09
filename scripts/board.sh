#!/usr/bin/env bash
# shellcheck disable=SC2016  # GraphQL $variables in single quotes are meant literally
# Small helper for the Unbiased kanban board (GitHub Projects v2).
#
#   scripts/board.sh add <issue-or-pr-url>             add to the board (Status unchanged)
#   scripts/board.sh set <issue-or-pr-url> <Status>    add if needed, then set Status
#   scripts/board.sh field <issue-or-pr-url> <Field> <Option>   set any single-select field
#   scripts/board.sh setid <item-id> <Field> <Option>  set a field on a known item, no item lookup
#   scripts/board.sh board                             print the project id and fields (fills BOARD_CACHE)
#   scripts/board.sh archive <issue-or-pr-url>         archive its card, so it leaves the board
#   scripts/board.sh restore <issue-or-pr-url> <Status>  unarchive its card, then set Status
#   scripts/board.sh prune                             archive every card whose issue or PR is closed
#
# Env: PROJECT_OWNER (default: repo owner), PROJECT_NUMBER (required),
#      GH_TOKEN with `project` scope (classic PAT) when run in Actions,
#      BOARD_CACHE (optional): file to keep the board lookup in, so several calls
#      in one job share a single GraphQL query. Needs bash 4.4+ (inherit_errexit).
#
# GraphQL is rate limited per user (5,000 points an hour for a PAT), and every
# issue or PR event runs this. So it asks only for the project id and its
# single-select fields (never the items), resolves issue and PR ids over REST,
# and fails with GitHub's own error message instead of a misleading one.
set -euo pipefail
shopt -s inherit_errexit  # so a failed lookup inside $(...) stops the script

OWNER="${PROJECT_OWNER:-Light52566}"
NUMBER="${PROJECT_NUMBER:?set PROJECT_NUMBER to the board number from its URL}"

die() { echo "board.sh: $*" >&2; exit 1; }

gh_or_die() { # <what failed> <gh args...>: stdout only on success; stderr only in the error
  local what="$1" errf out; shift
  errf=$(mktemp)
  if out=$(gh "$@" 2>"$errf"); then rm -f "$errf"; printf '%s' "$out"; return; fi
  out=$(cat "$errf"); rm -f "$errf"
  die "$what: $out"
}

board_json() { # {"id": ..., "fields": [{"id","name","options":[{"id","name"}]}]}
  if [ -n "${BOARD_CACHE:-}" ] && [ -s "$BOARD_CACHE" ]; then cat "$BOARD_CACHE"; return; fi
  local out
  out=$(gh_or_die "could not read project $OWNER/$NUMBER" api graphql -F number="$NUMBER" -f owner="$OWNER" -f query='
    query($owner: String!, $number: Int!) {
      repositoryOwner(login: $owner) {
        ... on User         { projectV2(number: $number) { ...board } }
        ... on Organization { projectV2(number: $number) { ...board } }
      }
    }
    fragment board on ProjectV2 {
      id
      fields(first: 50) { nodes { ... on ProjectV2SingleSelectField { id name options { id name } } } }
    }' --jq '.data.repositoryOwner.projectV2 | {id, fields: [.fields.nodes[] | select(.id != null)]}')
  [ -n "$out" ] && [ "$out" != null ] || die "project $OWNER/$NUMBER not found or token lacks the project scope"
  [ -n "${BOARD_CACHE:-}" ] && printf '%s' "$out" >"$BOARD_CACHE"
  printf '%s' "$out"
}

content_id() { # <issue-or-pr-url> -> GraphQL node id, via REST (no GraphQL points)
  local path
  path=$(sed -E 's#^https://github.com/([^/]+/[^/]+)/(issues|pull)/([0-9]+).*#\1 \2 \3#' <<<"$1")
  read -r repo kind num <<<"$path"
  [ -n "${num:-}" ] || die "not an issue or PR URL: $1"
  [ "$kind" = pull ] && kind=pulls
  gh_or_die "could not look up $1" api "repos/$repo/$kind/$num" --jq .node_id
}

item_id() { # add is idempotent and returns the existing item's id
  local project cid out
  project=$(board_json | jq -r .id)
  cid=$(content_id "$1")
  out=$(gh_or_die "could not add $1 to the board" api graphql -f project="$project" -f content="$cid" -f query='
    mutation($project: ID!, $content: ID!) {
      addProjectV2ItemById(input: {projectId: $project, contentId: $content}) { item { id } }
    }' --jq .data.addProjectV2ItemById.item.id)
  printf '%s' "$out"
}

set_field() { # <item-id> <field-name> <option-name>
  local board field_id option_id
  board=$(board_json)
  field_id=$(jq -r --arg f "$2" '.fields[] | select(.name==$f) | .id' <<<"$board")
  option_id=$(jq -r --arg f "$2" --arg o "$3" '.fields[] | select(.name==$f) | .options[] | select(.name==$o) | .id' <<<"$board")
  [ -n "$field_id" ] && [ -n "$option_id" ] || die "the board has no field '$2' with option '$3'"
  gh_or_die "could not set $2 = $3" api graphql -f project="$(jq -r .id <<<"$board")" -f item="$1" -f field="$field_id" -f option="$option_id" -f query='
    mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) {
      updateProjectV2ItemFieldValue(input: {projectId: $project, itemId: $item, fieldId: $field,
        value: {singleSelectOptionId: $option}}) { projectV2Item { id } }
    }' >/dev/null
}

project_mutation() { # <mutation name> <item-id>: archive or unarchive one card
  gh_or_die "could not $1 $2" api graphql -f project="$(board_json | jq -r .id)" -f item="$2" -f query="
    mutation(\$project: ID!, \$item: ID!) {
      $1(input: {projectId: \$project, itemId: \$item}) { clientMutationId }
    }" >/dev/null
}

closed_items() { # ids of cards whose issue or PR is closed or merged, 100 per GraphQL page
  local project page after=()
  project=$(board_json | jq -r .id)
  while :; do
    # No cursor on the first page: GitHub may reject an empty `after`.
    page=$(gh_or_die "could not list board items" api graphql -f project="$project" "${after[@]}" -f query='
      query($project: ID!, $cursor: String) {
        node(id: $project) { ... on ProjectV2 {
          items(first: 100, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes { id isArchived content { ... on Issue { state } ... on PullRequest { state } } }
          }
        } }
      }' --jq '.data.node.items')
    jq -r '.nodes[] | select(.isArchived | not) | select(.content.state == "CLOSED" or .content.state == "MERGED") | .id' <<<"$page"
    [ "$(jq -r .pageInfo.hasNextPage <<<"$page")" = true ] || break
    after=(-f cursor="$(jq -r .pageInfo.endCursor <<<"$page")")
  done
}

cmd="${1:-}"; shift || true
case "$cmd" in
  add)   item_id "$1" >/dev/null ;;
  set)   item=$(item_id "$1"); set_field "$item" Status "$2" ;;
  setid) set_field "$1" "$2" "$3" ;;   # <item-id> <Field> <Option>: no item lookup
  board) board_json ;;                 # print (and cache) the project id and fields
  field) item=$(item_id "$1"); set_field "$item" "$2" "$3" ;;
  archive) item=$(item_id "$1"); project_mutation archiveProjectV2Item "$item" ;;
  restore) item=$(item_id "$1"); project_mutation unarchiveProjectV2Item "$item"; set_field "$item" Status "$2" ;;
  prune)
    n=0; items=$(closed_items)  # assigned first so a failed lookup stops the script
    for item in $items; do project_mutation archiveProjectV2Item "$item"; n=$((n + 1)); done
    echo "archived $n closed cards" ;;
  *) sed -n '3,19p' "$0"; exit 1 ;;
esac

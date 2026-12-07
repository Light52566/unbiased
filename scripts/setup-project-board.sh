#!/usr/bin/env bash
# One-time setup of the "Unbiased roadmap" kanban board (GitHub Projects v2).
#
# Run it once, locally:
#   gh auth refresh -s project          # give your gh login the `project` scope
#   ./scripts/setup-project-board.sh
# or from Actions: Actions > "Set up project board" > Run workflow
# (needs the PROJECT_TOKEN secret).
#
# It creates the board, sets the Status columns, adds Size / Area / Priority
# fields, links the board to the repo, adds every open issue, and fills in the
# fields from each issue's labels. It is safe to re-run: it reuses a board with
# the same title and only adds what is missing.
set -euo pipefail

OWNER="${PROJECT_OWNER:-Light52566}"
REPO="${REPO:-Light52566/unbiased}"
TITLE="${PROJECT_TITLE:-Unbiased roadmap}"

say() { printf '\n==> %s\n' "$*"; }

say "Finding or creating project '$TITLE' for $OWNER"
NUMBER=$(gh project list --owner "$OWNER" --format json --limit 100 \
  | jq -r --arg t "$TITLE" '.projects[] | select(.title==$t) | .number' | head -1)
if [ -z "$NUMBER" ]; then
  NUMBER=$(gh project create --owner "$OWNER" --title "$TITLE" --format json --jq .number)
fi
PID=$(gh project view "$NUMBER" --owner "$OWNER" --format json --jq .id)
echo "Project #$NUMBER ($PID)"

gh project edit "$NUMBER" --owner "$OWNER" \
  --description "Kanban for Unbiased: milestones = roadmap phases, cards = issues sized XS-M." \
  --readme "$(cat docs/WORKFLOW.md 2>/dev/null || echo 'See docs/WORKFLOW.md in the repo.')" >/dev/null
gh project link "$NUMBER" --owner "$OWNER" --repo "$REPO" >/dev/null 2>&1 || true

FIELDS=$(gh project field-list "$NUMBER" --owner "$OWNER" --format json)
STATUS_ID=$(jq -r '.fields[] | select(.name=="Status") | .id' <<<"$FIELDS")

say "Setting Status columns"
gh api graphql -f query='
mutation($field: ID!) {
  updateProjectV2Field(input: {
    fieldId: $field
    singleSelectOptions: [
      {name: "Backlog",     color: GRAY,   description: "Triaged, not ready yet"}
      {name: "Ready",       color: BLUE,   description: "Scoped, unblocked, sized; pick from here"}
      {name: "In progress", color: YELLOW, description: "Someone (human or agent) is on it"}
      {name: "In review",   color: PURPLE, description: "PR open, waiting on review agent and a human"}
      {name: "Blocked",     color: RED,    description: "Waiting on a decision, secret or other issue"}
      {name: "Done",        color: GREEN,  description: "Merged or closed"}
    ]
  }) { projectV2Field { ... on ProjectV2SingleSelectField { id } } }
}' -f field="$STATUS_ID" >/dev/null

add_select_field() { # name, options...
  local name="$1"; shift
  if jq -e --arg n "$name" '.fields[] | select(.name==$n)' <<<"$FIELDS" >/dev/null; then
    echo "field $name exists"; return
  fi
  local IFS=,
  gh project field-create "$NUMBER" --owner "$OWNER" --name "$name" \
    --data-type SINGLE_SELECT --single-select-options "$*" >/dev/null
  echo "field $name created"
}

say "Creating custom fields"
add_select_field Size XS S M L
add_select_field Area app api worker db scoring infra ci data
add_select_field Priority P0 P1 P2
add_select_field Region global us eu tr

say "Adding open issues and filling fields from labels"
export PROJECT_OWNER="$OWNER" PROJECT_NUMBER="$NUMBER"
gh api "repos/$REPO/issues?state=open&per_page=100&page=1" > /tmp/issues1.json
gh api "repos/$REPO/issues?state=open&per_page=100&page=2" > /tmp/issues2.json
jq -s 'add | .[] | select(.pull_request|not) | {url: .html_url, labels: [.labels[].name], milestone: (.milestone.title // "")}' -c \
  /tmp/issues1.json /tmp/issues2.json | while read -r row; do
  url=$(jq -r .url <<<"$row")
  labels=$(jq -r '.labels | join(" ")' <<<"$row")
  ms=$(jq -r .milestone <<<"$row")
  echo "  $url"
  status=Backlog
  [[ " $labels " == *" status:ready "* || "$ms" == M0* ]] && status=Ready
  [[ " $labels " == *" status:blocked "* ]] && status=Blocked
  ./scripts/board.sh set "$url" "$status"
  for l in $labels; do
    case "$l" in
      size:*)     ./scripts/board.sh field "$url" Size "${l#size:}" ;;
      area:*)     ./scripts/board.sh field "$url" Area "${l#area:}" ;;
      priority:*) ./scripts/board.sh field "$url" Priority "$(tr '[:lower:]' '[:upper:]' <<<"${l#priority:}")" ;;
      region:*)   ./scripts/board.sh field "$url" Region "${l#region:}" ;;
    esac
  done
done

say "Done. Board: https://github.com/users/$OWNER/projects/$NUMBER"
cat <<MSG

Two things the API cannot do, so do them once in the browser:
  1. Open the board, click the view tab > Layout > Board, and group by Status.
     Add a second view "By milestone" (Table, group by Milestone) if you like.
  2. In the repo: Settings > Secrets and variables > Actions > Variables,
     add PROJECT_NUMBER = $NUMBER so the sync workflow and PM agent can find it.
MSG

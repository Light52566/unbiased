#!/usr/bin/env bash
# Sets a PR's review label from the verdict the review agent posted, so the label never
# depends on the agent remembering to do it. Used by .github/workflows/claude-review.yml.
#
#   scripts/review-label.sh <pr-number> <since>   since: ISO time (UTC) the review started
#
# Reads the newest "## Agent review:" comment a bot wrote or updated since then. Fails when
# there is none, because the run then ended without a review; the old label is removed too,
# as it is about an earlier commit. Env: REPO (owner/name), GH_TOKEN.
set -euo pipefail

PR="${1:?PR number}" SINCE="${2:?start time}"
OK=review:approved-by-agent
NO=review:changes-requested

remove() { # <label>: fine when the PR does not have it
  if gh api "repos/$REPO/issues/$PR/labels" --jq '.[].name' | grep -qxF "$1"; then
    gh api -X DELETE "repos/$REPO/issues/$PR/labels/$1" --silent
  fi
}

verdict=$(gh api "repos/$REPO/issues/$PR/comments?since=$SINCE&per_page=100" --jq '
  [.[] | select(.user.type == "Bot") | {at: .updated_at,
    line: (.body | split("\n") | map(select(startswith("## Agent review:"))) | last)}
   | select(.line)] | sort_by(.at) | last | .line // ""')

case "$verdict" in
  *✅*❌* | *❌*✅*) add='' ;; # the template line itself, not a verdict
  *✅*) add=$OK drop=$NO ;;
  *❌*) add=$NO drop=$OK ;;
  *) add='' ;;
esac

if [ -z "$add" ]; then
  remove "$OK"
  remove "$NO"
  echo "::error::The review agent finished without a verdict on PR $PR. Run the review again."
  exit 1
fi
remove "$drop"
gh api -X POST "repos/$REPO/issues/$PR/labels" -f "labels[]=$add" --silent
echo "PR $PR: $add"

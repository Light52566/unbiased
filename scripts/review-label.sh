#!/usr/bin/env bash
# Sets a PR's review label from the verdict the review agent posted, so the label never
# depends on the agent remembering to do it. Used by .github/workflows/claude-review.yml.
#
#   scripts/review-label.sh <pr-number> <since> [sha]
#     since: ISO time (UTC) the review started. sha: the commit it reviewed (default: PR head)
#
# Reads the newest "## Agent review:" comment a bot wrote or updated since then. Fails when
# there is none, because the run then ended without a review; the old label is removed too,
# as it is about an earlier commit.
# A passed review only counts once the CI workflow passed on the same commit: the script waits
# for it, and a failed CI run gives `review:changes-requested` and a comment that says why.
# Env: REPO (owner/name), GH_TOKEN, CI_TRIES and CI_PAUSE (how often and how many seconds apart
# to look for the CI result; 15 minutes in all by default).
set -euo pipefail

PR="${1:?PR number}" SINCE="${2:?start time}" SHA="${3:-}"
OK=review:approved-by-agent
NO=review:changes-requested

remove() { # <label>: fine when the PR does not have it
  if gh api "repos/$REPO/issues/$PR/labels" --jq '.[].name' | grep -qxF "$1"; then
    gh api -X DELETE "repos/$REPO/issues/$PR/labels/$1" --silent
  fi
}

ci_result() { # "<conclusion> <url>" of the newest CI run on $SHA, or nothing if it isn't done in time
  local try out
  for ((try = 1; try <= ${CI_TRIES:-60}; try++)); do
    out=$(gh api "repos/$REPO/actions/runs?head_sha=$SHA&event=pull_request&per_page=100" --jq '
      [.workflow_runs[] | select(.path | startswith(".github/workflows/ci.yml"))]
      | sort_by(.run_number) | last
      | select(.status == "completed") | "\(.conclusion) \(.html_url)"') || out=''
    if [ -n "$out" ]; then echo "$out"; return; fi
    sleep "${CI_PAUSE:-15}"
  done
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

if [ "$add" = "$OK" ]; then
  remove "$OK" # Until CI is done, an approval of an earlier commit must not stay.
  [ -n "$SHA" ] || SHA=$(gh api "repos/$REPO/pulls/$PR" --jq .head.sha)
  read -r ci url <<<"$(ci_result)" || true
  if [ -z "$ci" ]; then
    echo "::error::The review passed, but CI has no result yet for $SHA. Run the review again once CI is done."
    exit 1
  elif [ "$ci" != success ]; then
    add=$NO drop=$OK
    gh api -X POST "repos/$REPO/issues/$PR/comments" --silent \
      -f "body=The review found nothing blocking, but [CI did not pass]($url) on ${SHA:0:7} ($ci), so this PR is labelled \`$NO\`."
  fi
fi
remove "$drop"
gh api -X POST "repos/$REPO/issues/$PR/labels" -f "labels[]=$add" --silent
echo "PR $PR: $add"

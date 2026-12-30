#!/usr/bin/env bash
# Tests for scripts/review-label.sh with a fake `gh` on PATH: no network, no token.
# Run: bash scripts/review-label.test.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
export LOG="$tmp/gh.log" COMMENTS="$tmp/comments.json" LABELS="" CI="success" CI_TRIES=2 CI_PAUSE=0 PATH="$tmp/bin:$PATH" REPO=acme/app
mkdir "$tmp/bin"
cat >"$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
case "$*" in
  *"-X "*) printf '%s\n' "$*" >>"$LOG" ;;
  */comments*) while [ "$1" != --jq ]; do shift; done; jq -r "$2" "$COMMENTS" ;;
  */labels*) printf '%s\n' "$LABELS" ;;
  */actions/runs*) # An older run that passed, another workflow, then the newest CI run ($CI)
    while [ "$1" != --jq ]; do shift; done
    jq -n --arg ci "$CI" '
      def run($n; $file; $c): {run_number: $n, path: ".github/workflows/\($file)", html_url: "url\($n)",
        status: (if $c == "" then "in_progress" else "completed" end), conclusion: $c};
      {workflow_runs: [run(2; "ci.yml"; $ci), run(1; "ci.yml"; "success"), run(9; "claude-review.yml"; "success")]}' |
      jq -r "$2" ;;
  */pulls/*) echo abc1234def ;;
esac
GH
chmod +x "$tmp/bin/gh"

fail=0
run() { # <name> <expected exit> <expected writes, joined with ;>
  : >"$LOG"
  local code=0 writes
  bash "$here/review-label.sh" 7 2026-01-01T00:00:00Z >/dev/null || code=$?
  writes=$(sed -E 's#^api -X POST repos/acme/app/issues/7/comments .*(CI did not pass).*#COMMENT#; s#^api -X ([A-Z]+) repos/acme/app/issues/7/labels(/| -f labels\[\]=)([^ ]+).*#\1 \3#' "$LOG" | paste -sd';')
  if [ "$code" = "$2" ] && [ "$writes" = "$3" ]; then echo "ok   $1"
  else echo "FAIL $1: exit $code, writes '$writes'"; fail=1; fi
}
bot() { jq -n --arg at "$1" --arg body "$2" '{user: {type: "Bot"}, updated_at: $at, body: $body}'; }
OK='## Agent review: ✅ Ready for human review' NO='## Agent review: ❌ Changes needed'

{ bot 1 "$NO"; bot 2 "**Claude finished**"$'\n---\n'"$OK"$'\n**Checks:** tests ❌ then ✅'; } | jq -s . >"$COMMENTS"
LABELS=review:changes-requested run "a passed re-review swaps the label" 0 \
  "DELETE review:changes-requested;POST review:approved-by-agent"

bot 1 "$NO" | jq -s . >"$COMMENTS"
LABELS=area:api run "changes needed on a first review" 0 "POST review:changes-requested"

bot 1 "### Already fixed on this branch" | jq -s . >"$COMMENTS"
LABELS=review:changes-requested run "no verdict fails and drops the old label" 1 \
  "DELETE review:changes-requested"

jq -n --arg body "$OK" '[{user: {type: "User"}, updated_at: "1", body: $body}]' >"$COMMENTS"
LABELS="" run "a person's comment is not a verdict" 1 ""

bot 1 "$OK" | jq -s . >"$COMMENTS"
CI=failure LABELS=review:approved-by-agent run "a passed review with failed CI is not approved" 0 \
  "DELETE review:approved-by-agent;COMMENT;DELETE review:approved-by-agent;POST review:changes-requested"

CI="" LABELS=review:approved-by-agent run "no CI result yet: no approval" 1 "DELETE review:approved-by-agent"

exit "$fail"

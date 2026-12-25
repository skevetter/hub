#!/usr/bin/env bash
set -euo pipefail

# Prints the state of the required check for a pushed commit across the named workflows:
# success, failure, pending or missing. A run that is still going is pending without reading
# its jobs, so a wait costs one request per poll.
check_state() {
  local sha="$1" branch="$2" workflow runs id status results state=missing
  shift 2
  for workflow in "$@"; do
    runs=$(gh api --paginate \
      "repos/$GITHUB_REPOSITORY/actions/workflows/$workflow/runs?head_sha=$sha&event=push&branch=$branch&per_page=100" \
      --jq '.workflow_runs[] | "\(.id) \(.status)"') || return 1
    while read -r id status; do
      [[ -n "$id" ]] || continue
      if [[ "$status" != completed ]]; then
        state=pending
        continue
      fi
      results=$(gh api --paginate "repos/$GITHUB_REPOSITORY/actions/runs/$id/jobs?per_page=100" |
        jq -r '.jobs[] | select(.name == "check / required") | .conclusion // "pending"') || return 1
      if grep -qxF success <<< "$results"; then
        echo success
        return 0
      fi
      if [[ "$state" == missing ]]; then state=failure; fi
    done <<< "$runs"
  done
  echo "$state"
}

# Waits for the Main checks run of this push. The release run holds the release lock while it
# waits, so releases stay in push order while their checks overlap.
await() {
  local deadline=$((SECONDS + ${CHECK_WAIT_SECONDS:-2400}))
  local start_deadline=$((SECONDS + ${CHECK_START_SECONDS:-300})) state
  while :; do
    state=$(check_state "$GITHUB_SHA" "$GITHUB_REF_NAME" main-check.yml) || {
      echo "::warning::Unable to read the check state; trying again"
      state=unknown
    }
    case "$state" in
      success) return 0 ;;
      failure)
        echo "::error::Required checks did not pass for $GITHUB_SHA. Re-run the failed jobs of its Main checks run, then this job."
        return 1
        ;;
      missing)
        if ((SECONDS >= start_deadline)); then
          echo "::error::No Main checks run started for $GITHUB_SHA"
          return 1
        fi
        ;;
    esac
    if ((SECONDS >= deadline)); then
      echo "::error::Timed out waiting for the required checks of $GITHUB_SHA"
      return 1
    fi
    sleep "${CHECK_POLL_SECONDS:-20}"
  done
}

case "${1:-}" in
  await) await ;;
  state) check_state "${@:2}" ;;
  *)
    echo "Unknown checks command" >&2
    exit 2
    ;;
esac

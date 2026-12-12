#!/usr/bin/env bash
# Says so when an advisory AI reviewer didn't review a pull request, and raises
# an alert when it keeps not reviewing (Stratum issue SI-104).
#
# Advisory reviewers (today claude-review.yml) never block a PR, so a reviewer
# that fails on every run looks exactly like one that found nothing: the PR is
# green and nobody notices. This script, run by the reviewer workflow's report
# job, does two things:
#
#   note    One line in the job summary and one comment on the PR saying the
#           review didn't run, and why ("timed out", "daily cap reached").
#   streak  When this run and the STREAK-1 runs before it all didn't review,
#           opens one GitHub issue naming the reviewer and the reason;
#           when a run reviews again, closes it.
#
# DETAIL is one of a few fixed phrases the workflow picks from the job's own
# outcome (daily cap reached, timed out or cancelled, the review step failed,
# no answer came back). It is never the reviewer's or the provider's error
# text: that text can carry credentials, and these lines are posted on PRs and
# issues anyone can read.
#
# A run "didn't review" when its job ran the step named NOTE_STEP, and the cap
# skipped it when its job ran the step named CAP_STEP: each runs only then, so
# the Actions jobs API records the answer for every past run without the
# workflow keeping any state of its own.
#
# Run it from the base branch, never from the pull request's own checkout: it
# holds a token that can write comments and issues.
#
# Inputs (environment): MODE (note|streak), REVIEWER (display name),
# WORKFLOW_FILE, NOTE_STEP, CAP_STEP, STATUS (ran|failed|capped), DETAIL (one of
# the fixed phrases above), PR_NUMBER, STREAK (default 3), GH_TOKEN, and
# GitHub's own GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SERVER_URL,
# GITHUB_STEP_SUMMARY.
set -euo pipefail

STREAK="${STREAK:-3}"
# Runs read per page, and the most pages read, before the streak is left
# undecided (100 x 10 = the last 1,000 runs).
RUNS_PER_PAGE="${RUNS_PER_PAGE:-100}"
MAX_PAGES="${MAX_PAGES:-10}"
repo="$GITHUB_REPOSITORY"
run_url="${GITHUB_SERVER_URL}/${repo}/actions/runs/${GITHUB_RUN_ID}"
alert_title="Advisory review keeps failing: ${REVIEWER}"
footer=$'\n\n---\n_Posted by the advisory review check (SI-104). Advisory reviews never block a PR._'

# DETAIL must be one of the fixed phrases. Anything else (a caller passing
# through raw error text by mistake) is replaced, so nothing unvetted is posted.
reason() {
  case "${DETAIL:-}" in
    "daily cap reached" | "timed out or cancelled" | "the review step failed" | "no answer came back") echo "$DETAIL" ;;
    *) echo "the review step failed" ;;
  esac
}

summary_line() {
  if [ "$STATUS" = "capped" ]; then
    echo "${REVIEWER} skipped this PR: daily cap reached."
  else
    echo "${REVIEWER} didn't review this PR: $(reason)."
  fi
}

note() {
  local line
  line=$(summary_line)
  echo "$line"
  echo "$line" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
  if [ -n "${PR_NUMBER:-}" ]; then
    # Best effort: a comment that fails to post must not fail the job.
    gh api "repos/${repo}/issues/${PR_NUMBER}/comments" \
      -f body="${line} ([run](${run_url}))${footer}" > /dev/null \
      || echo "::warning::Could not comment on PR #${PR_NUMBER}."
  fi
}

# What a run of this workflow came to, from which of its note steps ran:
# "missed" (NOTE_STEP ran, so the review didn't happen), "capped" (the step
# named CAP_STEP ran, so the daily cap skipped it), "reviewed" (neither, and the
# run has finished), "pending" (neither yet, and the run is still going), or
# "unknown" when GitHub didn't answer, which is never read as a review.
# $1 is the run id, $2 its status ("completed" or not).
# A note step that ran but failed (its script missing, a comment that didn't
# post) still ran, and it runs only when the review didn't, so only a skipped
# or cancelled step counts as not run.
run_state() {
  local steps
  if ! steps=$(gh api "repos/${repo}/actions/runs/$1/jobs" \
    --jq "[.jobs[].steps[] | select(.conclusion == \"success\" or .conclusion == \"failure\") | .name] | join(\"\\n\")"); then
    echo unknown
    return 0
  fi
  if printf '%s\n' "$steps" | grep -qxF "$NOTE_STEP"; then
    echo missed
  elif [ -n "${CAP_STEP:-}" ] && printf '%s\n' "$steps" | grep -qxF "$CAP_STEP"; then
    echo capped
  elif [ "${2:-completed}" != "completed" ]; then
    echo pending
  else
    echo reviewed
  fi
}

# Every page of open issues, so an alert is found however many issues are open.
# Lowest number first, so every run picks the same alert.
open_alerts() {
  gh api --paginate "repos/${repo}/issues?state=open&per_page=100" \
    --jq ".[] | select(.pull_request == null and .title == \"${alert_title}\" and .user.login == \"github-actions[bot]\") | .number" \
    | sort -n
}

open_alert_number() {
  local all
  all=$(open_alerts) || return 1
  printf '%s\n' "$all" | sed '/^$/d' | head -n 1
}

streak() {
  # A run the daily cap skipped neither failed nor reviewed: it says nothing
  # about whether the reviewer works.
  [ "$STATUS" = "capped" ] && return 0
  local existing
  if ! existing=$(open_alert_number); then
    echo "::warning::Could not list open issues, so the alert state is unknown this time."
    return 0
  fi

  if [ "$STATUS" = "ran" ]; then
    if [ -n "$existing" ]; then
      gh api "repos/${repo}/issues/${existing}/comments" \
        -f body="${REVIEWER} reviewed a PR again ([run](${run_url})), so this alert is closed.${footer}" > /dev/null || true
      gh api -X PATCH "repos/${repo}/issues/${existing}" -f state=closed -f state_reason=completed > /dev/null || true
      echo "Closed alert #${existing}."
    fi
    return 0
  fi

  # Walk back through this workflow's other runs, newest first, that got as far
  # as the review job. A run whose review job was skipped (a draft, a fork, a
  # bot-sent event) has every job skipped, so GitHub records it as skipped and
  # it is passed over; only event=pull_request runs are read, so dispatched
  # runs don't count either. A cancelled run counts too, since a review that
  # hit the job timeout ends cancelled; its report job still ran the note step,
  # and one cancelled before that reads as reviewed, which can only delay an
  # alert.
  #
  # Runs still going are read too. Each run notes a miss before it looks at the
  # streak, so of two runs failing at the same moment, the one that looks
  # second sees the other's note and counts it; a run still going that hasn't
  # noted anything yet ("pending") is passed over, like a capped one. A run the
  # cap skipped neither breaks nor extends the streak; a finished run that
  # reviewed ends it.
  #
  # Pages are read until the streak is decided, up to MAX_PAGES. A lookup GitHub
  # doesn't answer, or a streak still undecided after the last page, leaves it
  # undecided: this run opens no alert, says so in its log, and the next
  # failing run asks again.
  local page=1 rows missed=0 links="" decided=""
  while [ -z "$decided" ] && [ "$page" -le "$MAX_PAGES" ]; do
    if ! rows=$(gh api "repos/${repo}/actions/workflows/${WORKFLOW_FILE}/runs?event=pull_request&per_page=${RUNS_PER_PAGE}&page=${page}" \
      --jq ".workflow_runs[] | select(.id != ${GITHUB_RUN_ID}) | if (.status != \"completed\" or .conclusion == \"success\" or .conclusion == \"failure\" or .conclusion == \"cancelled\") then \"\\(.id) \\(.status)\" else \"\\(.id) passed-over\" end"); then
      echo "::warning::Could not list earlier ${WORKFLOW_FILE} runs, so the failure streak is unknown this time."
      return 0
    fi
    # Every run on the page gives a line (a skipped one says "passed-over"), so
    # an empty answer means the listing really has ended, not that a page held
    # only skipped runs.
    [ -z "$rows" ] && { decided=end; break; }
    while read -r id status; do
      [ -z "$id" ] && continue
      [ "$status" = "passed-over" ] && continue
      case "$(run_state "$id" "$status")" in
        missed)
          missed=$((missed + 1))
          links="${links}"$'\n'"- ${GITHUB_SERVER_URL}/${repo}/actions/runs/${id}"
          if [ "$missed" -ge "$((STREAK - 1))" ]; then decided=streak; break; fi
          ;;
        capped | pending) ;;
        unknown)
          echo "::warning::Could not read run ${id}, so the failure streak is unknown this time."
          return 0
          ;;
        *) decided=reviewed; break ;;
      esac
    done <<< "$rows"
    page=$((page + 1))
  done
  if [ -z "$decided" ]; then
    echo "::warning::Read the last $((MAX_PAGES * RUNS_PER_PAGE)) runs without finding a review or ${STREAK} misses in a row, so the failure streak is unknown this time."
    return 0
  fi
  echo "Earlier runs without a review, back to the last one that reviewed: ${missed}."
  if [ "$missed" -lt "$((STREAK - 1))" ]; then
    return 0
  fi

  local cause body
  cause=$(reason)
  if [ -n "$existing" ]; then
    gh api "repos/${repo}/issues/${existing}/comments" \
      -f body="Still not reviewing ([run](${run_url})): ${cause}.${footer}" > /dev/null || true
    echo "Alert #${existing} is already open."
    return 0
  fi
  body="${REVIEWER} has not reviewed the last ${STREAK} pull requests it ran on. Latest reason: **${cause}**. The run logs below have the details.

Runs:
- ${run_url}${links}

It is advisory, so every one of those PRs stayed green with nothing reviewed. Where to look: \`docs/runbooks/ai-review.md\`. This issue closes itself when ${REVIEWER} reviews a PR again.${footer}"
  gh api "repos/${repo}/issues" -f title="$alert_title" -f body="$body" > /dev/null \
    || { echo "::warning::Could not open the alert issue."; return 0; }
  echo "::warning::${alert_title} (${cause}). Opened an alert issue."

  # Two runs on different PRs can both find no alert and both open one. Keep the
  # oldest and close the rest, so there is one alert to watch. The pause gives
  # an issue opened at the same moment time to show in the listing; a pair that
  # still misses each other leaves a duplicate for a person to close.
  sleep "${DEDUPE_WAIT:-10}"
  local open_ones keep
  open_ones=$(open_alerts) || open_ones=""
  keep=$(printf '%s\n' "$open_ones" | head -n 1)
  for number in $open_ones; do
    [ "$number" = "$keep" ] && continue
    gh api "repos/${repo}/issues/${number}/comments" -f body="Duplicate of #${keep}.${footer}" > /dev/null || true
    gh api -X PATCH "repos/${repo}/issues/${number}" -f state=closed -f state_reason=not_planned > /dev/null || true
    echo "Closed duplicate alert #${number}."
  done
}

case "${MODE:-}" in
  note) note ;;
  streak) streak ;;
  *) echo "MODE must be note or streak" >&2; exit 2 ;;
esac

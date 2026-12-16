# AI code review on our own pull requests

Two reviewers comment on every ready pull request to this repository. None is a required check
or a merge gate; their findings are advisory and AGENTS.md says how to read them before merging.

| Reviewer | Where it runs | What it costs |
|---|---|---|
| **Stratum Review** | Stratum's own evaluation of the change, and its GitHub review | metered per change (AI Gateway) |
| **Claude Code review** (`claude[bot]`) | `.github/workflows/claude-review.yml`, once per PR | Jordan's Claude subscription, $0 extra |

PR-Agent ran here until December 2026; see [PR-Agent (retired)](#pr-agent-retired). CodeRabbit
reviewed here until its subscription ended on Dec 12, 2026 (Stratum issue #162). Its one custom
check, "User-facing changes are documented", already runs as Stratum Review's `docs` check
(`stratum/review/docs`, SI-61), so nothing it checked is left uncovered.

## Claude Code review

`.github/workflows/claude-review.yml` runs the official Claude Code GitHub Action
(`anthropics/claude-code-action`, pinned by commit) once per non-draft, non-fork PR, on opened /
ready_for_review. A PR marked ready by Stratum's "Mark ready" button (sent as
`stratum-eng[bot]`) is reviewed too. Pushes and reopening a closed PR do not start another
review; re-run the job from the PR's checks for a fresh look.

**What it does.** A step writes the PR's title and description (from the event) and its diff
(computed locally from the merge commit) into `.claude-review/` in the checkout. Claude reads
those, explores the repository to confirm each problem (callers, other code paths, tests, docs,
the OpenAPI spec), and posts one inline comment per confirmed problem as `claude[bot]`. Its
final answer is a short summary (findings by severity, or "No problems found."), which a
separate `summary` job posts as one comment headed "Claude Code review" from
`github-actions[bot]`.

**Its instructions** are the "thorough brief" from the Dec 9 reviewer eval: the same task as
`AGENT_REVIEW_PROMPT` in `tests/review-eval/agents.ts`, with the eval's JSON answer replaced by PR
comments, plus the AGENTS.md, design-rules and `.stratum/review.md` security-checklist pass.
On the SI-29 eval set that brief found 12 of the 22 bar findings, the same as Codex on GPT-6.2
Sol, where Anthropic's `code-review` plugin procedure (which this workflow ran until Dec 2026)
found 1 of 22 (`docs/developer/review-evals.md`). Change the brief in both places, or say in the
eval doc that the live reviewer no longer matches what was measured.

**Billing.** It authenticates with a Claude subscription token, not an API key, so a review
spends the subscriber's plan usage, not money. Anthropic allows that token for the subscriber's
own work only: use this workflow on repositories we own, never to review other people's
projects (Stratum Review for outside projects stays on API keys).

**Setup.** Run `claude setup-token` on a machine signed in to the subscription, and save the
printed token as the repository Actions secret `CLAUDE_CODE_OAUTH_TOKEN`. The Claude GitHub App
must be installed on the repository (the action exchanges the job's `id-token` for an app token
to post comments; the workflow's own token is read-only).

**Bounds.** At most about 20 reviews a day (UTC), counted from the Actions API per attempt, by run
id and attempt number, so a run's earlier attempts still count after a re-run: an attempt counts
when its review step started that day, or while it is still going once the cap let it through. An
attempt the cap stopped doesn't count, and neither does one still waiting its turn at the cap.
Reviews on pull request events stop at 15, so at least 5 a day are left for the workshop's
dispatched reviews (barring the re-run case below), which may use up to the full 20. Past the cap
the review is skipped and the job stays green; a count the Actions API won't give fails the job
without reviewing, which the report job notes on the PR (SI-136).

The pull request check runs in a short job of its own, `review_cap`, one at a time across all pull
requests (SI-268): a concurrency group with `queue: max`, so two runs starting together can't both
take the last of the 15, and checks that arrive together wait in order instead of GitHub cancelling
all but the newest (it keeps only one waiting run per group without `queue: max`, and cancels past
100 waiting). Only the check waits; the reviews themselves still run side by side. Dispatched
reviews queue the same way in their own group, so the two never hold each other up. Two counts
still don't wait their turn, each a run over at most: a re-run of the `review` job alone (from the
PR's checks), which counts again inside that job because GitHub doesn't re-run `review_cap` with
it, so two such re-runs at the same moment can both pass; and a pull request check and a dispatched
one at the same moment, which can take the day a run past 20 but can't take pull requests past 15.
The review job has a 20-minute timeout, and the review step is `continue-on-error`: an expired
token or a hit usage limit leaves the PR green.

**When a review doesn't run (SI-104).** A separate `report` job runs after every review job that
started (including one that hit its timeout) and works out what happened from the job's result
and outputs alone. When the review didn't happen, the job summary and one comment on the PR say
so in one line, with one of four fixed reasons: *daily cap reached*, *timed out or cancelled*,
*the review step failed*, or *no answer came back*. It never posts the reviewer's or the
provider's error text, since that can carry a credential; the run log linked from the comment is
where to look. When three runs in a row didn't review, it opens one GitHub issue titled
*Advisory review keeps failing: Claude Code review*, comments on it while the failures go on,
and closes it the next time a review runs. If two runs open one at the same moment, the newer is
closed as a duplicate. Runs the daily cap skipped are not counted. Runs still going count once
they have noted their miss, so two runs failing at the same moment still add up; the walk reads
back through up to the last 1,000 runs, and if that settles nothing it opens no alert and says
so in the log. The script is
`.github/scripts/advisory-review-report.sh`, checked out from the base branch so a pull request
can't change the code that runs with the job's write token.

**Security posture.**
- The reviewer has no shell, no edits and no web access (`--permission-mode default` with a
  strict list). It may read only the checkout: `Read(./**)` is allowed, and deny rules, which
  win over any allow and also bind Glob and Grep, block `/proc`, `/sys`, `/tmp`, the runner's
  temp dir and Claude's own config. Symlinks are removed from the checkout before it starts.
  So a crafted PR cannot get it to read or post the subscription token (`CLAUDE_CODE_OAUTH_TOKEN`)
  or the app token, both of which live only in process environments.
- The only tokens that can write to the PR outside the action are the `summary` job's
  `pull-requests: write` workflow token and the `report` job's (`pull-requests` and `issues`
  write, for the SI-104 note and alert), in jobs that never run the model. The `summary` job
  reads the review's JSON answer through `env` (never interpolated into the script), redacts
  anything token-shaped, and posts it with `--body-file`. The `report` job posts fixed text
  only and runs the report script from the base branch. The review job's own token is
  read-only.
- Fork PRs are skipped (no secrets, and the action refuses forks by default); bot senders are
  skipped except the Stratum app's ready_for_review. The action is pinned by commit SHA; the
  trigger is `pull_request`, never `pull_request_target`.
- Prompt injection is an accepted residual risk: the diff and description are author-controlled
  input. The blast radius is a misleading comment, which is why reviews are advisory.

**A fresh review after more pushes.** Re-run the job from the PR's checks, or mark the PR draft
and ready again.

**Turning it off.** Disable the workflow in the Actions tab, or delete the secret (the step then
fails softly). To remove it, delete `.github/workflows/claude-review.yml` and the secret.

## PR-Agent (retired)

`.github/workflows/pr-agent.yml` ran [PR-Agent](https://github.com/qodo-ai/pr-agent) on GLM-5.3
through Cloudflare AI Gateway on every ready PR, plus `/review`, `/describe`, `/improve` and
`/ask` comment commands. It was removed in December 2026 (Stratum issue SI-38) to fit Stratum's
running costs into $50 a month: it cost about $0.07 a review, about $45 a month at our pace, and
the Claude Code review with the thorough brief finds more at no extra cost. Comment commands no
longer do anything.

Its repository secrets `CLOUDFLARE_AI_TOKEN` and `AI_GATEWAY_COMPAT_BASE` are no longer used by
any workflow and can be deleted. To bring it back, restore the workflow from git history; its
settings and the reasons for each (timeouts, prompt budget, daily cap) are documented in the
file's comments and in this runbook's history.

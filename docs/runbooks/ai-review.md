# AI code review on our own pull requests

Three reviewers comment on every ready pull request to this repository. None is a required check
or a merge gate; their findings are advisory and AGENTS.md says how to read them before merging.

| Reviewer | Where it runs | What it costs |
|---|---|---|
| **Stratum Review** | Stratum's own evaluation of the change, and its GitHub review | metered per change (AI Gateway) |
| **Claude Code review** (`claude[bot]`) | `.github/workflows/claude-review.yml`, once per PR | Jordan's Claude subscription, $0 extra |
| CodeRabbit | CodeRabbit's GitHub App | subscription, to be cancelled once Claude Code review has proven itself |

PR-Agent ran here until December 2026; see [PR-Agent (retired)](#pr-agent-retired).

## Claude Code review

`.github/workflows/claude-review.yml` runs the official Claude Code GitHub Action
(`anthropics/claude-code-action`, pinned by commit) once per non-draft, non-fork PR, on opened /
reopened / ready_for_review. A PR marked ready by Stratum's "Mark ready" button (sent as
`stratum-eng[bot]`) is reviewed too. Pushes do not start another review.

**What it does.** Claude reads the PR's description and diff with `gh pr view` / `gh pr diff`,
explores the checked-out repository to confirm each problem (callers, other code paths, tests,
docs, the OpenAPI spec), and posts one inline comment per confirmed problem plus one summary
comment. Comments come from `claude[bot]`.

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

**Bounds.** At most 20 successful runs a day (a best-effort check-then-act cap against the
Actions API; past it the review is skipped and the job stays green), a 20-minute job timeout,
and the review step is `continue-on-error`: an expired token or a hit usage limit leaves the PR
green.

**Security posture.**
- The tools are a strict list (`--permission-mode default`): read files in the checkout, read
  this PR, post comments. Edits, commits, other shell commands and web access are denied.
- Fork PRs are skipped (no secrets, and the action refuses forks by default); bot senders are
  skipped except the Stratum app's ready_for_review.
- The workflow token has read permissions only; the action is pinned by commit SHA; the trigger
  is `pull_request`, never `pull_request_target`.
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

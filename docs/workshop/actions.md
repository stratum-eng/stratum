# The workshop in GitHub Actions

The workshop runs as a scheduled GitHub Actions workflow,
[`.github/workflows/workshop.yml`](../../.github/workflows/workshop.yml), so it
needs no chat session to start anything. This page is its runbook: what it
needs, how to turn it off, what it costs and how a change gets merged. What the
agents do is in [`README.md`](README.md) and the prompts beside it.

## Setup

Two secrets, both repository secrets on `stratum-eng/stratum`:

| Secret | What | Who sets it |
| --- | --- | --- |
| `CLAUDE_CODE_OAUTH_TOKEN` | The Claude subscription token the agents run on. Already set for the Claude Code review trial (`claude-review.yml`). | Jordan |
| `STRATUM_API_TOKEN` | A Stratum API token, **read-write**, **limited to the `@stratum/stratum` project**, with an expiry. Create it in Stratum under Settings, signed in. It acts as its owner, so the agents can sync, evaluate, update issues and promote (an agent token can't: see `docs/user-guide/mcp.md`). Like every scoped token, it can't promote a change that edits `.github/`, and can't mark a pull request ready on Stratum. | Jordan |

Without `STRATUM_API_TOKEN` the gate stops every run with "the
STRATUM_API_TOKEN secret is not set". An agent token (`stratum_agent_…`, from
Settings > Agents) in its place fails every run at the gate, before anything
reaches Stratum, with a message naming the token to use instead; a token Stratum
refuses (revoked, expired, wrong scope) fails it with Stratum's answer. Neither
message includes the token.

Optional repository variables. A count that isn't a whole number 0 or more
reads as 0, so a typo stops work rather than lifting a cap:

| Variable | Default | What |
| --- | --- | --- |
| `WORKSHOP` | on | `off` stops every run at the gate |
| `WORKSHOP_SLOTS` | 2 | Agent jobs per run (the ramp's slots). The work job's `max-parallel` is 2, so going past 2 also needs a workflow change |
| `WORKSHOP_DAILY_TASKS` | 2 | New tasks the workshop may start in a Central-time day. Resuming or reviewing an existing task doesn't count |
| `WORKSHOP_FOREMAN_MAX_TURNS`, `WORKSHOP_FOREMAN_BUDGET_USD` | 60, 3 | Caps on one foreman run |
| `WORKSHOP_MAX_TURNS`, `WORKSHOP_BUDGET_USD` | 200, 12 | Caps on one role run |

## Turning it off

- **Pause:** open a Stratum issue titled `workshop-pause: <reason>` (or label
  one `workshop-pause`). The next run stops at the gate, merges included. Close
  it to resume.
- **Off:** set the repository variable `WORKSHOP` to `off`.
- **Now:** cancel the running workflow run in the Actions tab. A role run
  stopped mid-task resumes from the issue, the change and the pull request next
  time.

## What a run does

Hourly at minute 7, from 8 AM to 8 PM Central (the cron covers both CST and
CDT; the gate drops the hours outside). `workflow_dispatch` runs it any time,
and its **dry run** option runs the foreman but starts and merges nothing. One
run at a time: a run that is waiting is replaced by the next, never stacked.

1. **Gate** (`scripts/workshop.mjs`, no model): hours, the off switches, an open
   GitHub issue labelled `release-blocked` (no merges while it is open), today's
   scoreboard issue, and how many tasks today has started.
2. **Merge pass** (no model), for each open pull request from a `stratum/chg_*`
   branch whose body has a `Workshop: SI-<n>` line, whose issue is an open,
   claimed workshop task, and which touches nothing out of bounds:
   - a **draft** whose checks are all green (the four required checks,
     `stratum/evaluation`, and every other check) is marked ready, and the Claude
     Code review is started on it;
   - a **ready** pull request is squash-merged, pinned to its head commit, when
     every check is green, a Claude Code review has succeeded on that commit,
     PR-Agent isn't running, no review requests changes, no review thread is
     unresolved and GitHub reports it mergeable. Its issue's status becomes
     `merged in PR #N` and the issue is closed;
   - a Claude Code review that failed on the head commit is started again, and
     after two failures the pull request is left for a person;
   - anything else waits, or is left for a builder to fix (the foreman resumes
     it).

   After a merge it starts `CI - Main Branch` (`ci.yml`), which deploys. Each
   pass also catches up on what an earlier one couldn't finish: it starts
   `ci.yml` if `main`'s head has no run, and closes the issue of a recently
   merged workshop pull request that is still open.
3. **Foreman**: Claude Code with `foreman.md`. Triage, contracts, and a plan.
4. **Plan** (no model): keeps the assignments that fit the slots and the day's
   cap, checks each against its issue, and logs each new task on the
   scoreboard before it starts.
5. **Work**: one job per assignment, Claude Code in its role
   (`roles/<role>.md`).
6. **After the agents** (no model): makes the GitHub writes the agents asked
   for, after checking each, and writes each agent run's token use to the
   scoreboard.

## Why the merge is a script

Code reaches GitHub only through Stratum: a role run works in a Stratum
workspace, opens a change, passes its gates and the judge, and promotes it, and
Stratum opens the pull request. Its GitHub token can read and comment, and
can't push or merge.

The merge pass does the last two steps with the workflow's own `GITHUB_TOKEN`.
GitHub starts no workflow for an event that token raises, except
`workflow_dispatch` ([GitHub docs](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)).
So:

- the merge doesn't trigger `ci.yml`'s push: the merge pass dispatches `ci.yml`,
  as Release Autopilot does;
- marking ready doesn't start the review workflows: the merge pass dispatches
  `claude-review.yml` with the pull request and its head commit, and doesn't
  merge until that run has succeeded. A dispatched review that posts nothing
  fails its run, over the review's daily cap included, so it is retried, never
  taken as clean. The dispatched review posts its findings
  as github-actions[bot], not the Claude app, because the action only starts its
  inline-comment tool on a `pull_request` event;
- PR-Agent and the pull request preview don't run on these pull requests (the
  preview's guard also skips later pushes; see Guardrails).
  CodeRabbit (a GitHub App, not a workflow) and Stratum Review still do.

GitHub's auto-merge isn't used for the same reason: a merge it makes for
`GITHUB_TOKEN` starts no deploy.

## What it costs

Usage of the Claude subscription behind `CLAUDE_CODE_OAUTH_TOKEN` is the limit,
not money or Actions minutes (the repository is public). Every run is capped:
turns (`--max-turns`), Claude Code's own spend estimate (`--max-budget-usd`;
an estimate, not a bill) and time (25 minutes for the foreman, 75 for a role
run). New tasks are capped per day.

Each agent run writes one `workshop-usage:` line to the day's scoreboard issue:
tokens in, out, cache read and cache write, turns, and the estimate. The daily
report adds them up.

## Guardrails

- Out-of-bounds paths (`README.md`, "Out of bounds") are refused twice: Stratum
  won't let a scoped token promote a `.github/` change, and the merge pass skips
  any pull request touching the list, including by renaming a file out of it.
- **The agents' GitHub token is read-only** (contents, pull requests and issues
  all read). Code reaches GitHub only through Stratum. Every other write an agent
  wants (a review, a reply on a thread, a resolved thread, dismissing a stale
  CodeRabbit request for changes, the foreman's soak ledger) goes in its final
  answer, and the "After the agents" job, which runs no model, makes it after
  checking it: only on the open workshop pull request for that agent's own
  issue, a reply or thread only on that pull request, a review only on its
  current head and only as a comment, a dismissal only of CodeRabbit's request
  for changes, a resolved thread only if a review bot started it (a person's
  thread, anyone's on this public repository, holds the merge until a person
  resolves it), at most 50 writes per run with the soak ledger counted. Whose
  writes they are comes from the artifact's name, which the workflow sets, not
  from the agent's file.
- **Nothing shaped like a credential leaves an agent's machine through the
  workshop's own channels.** The "After the agents" job refuses any GitHub write
  with a field that carries a Claude, Stratum, GitHub or bearer token; the
  foreman's report and soak ledger have such text replaced with `[redacted]`;
  the usage artifact is redacted before upload (anyone signed in to GitHub can
  download this repository's artifacts) and only `.png` screenshots are
  uploaded; and the Stratum relay refuses a request that carries one. GitHub
  masks secrets in logs, not in what its API posts. These filter known shapes:
  an agent with a shell can still read the Claude token from its own
  environment and send it out encoded or over the network, which only an
  egress allowlist closes.
- **The dispatched Claude Code review splits reading from writing.** Its
  `review_dispatched` job runs the model over the pull request's code with a
  read-only token (no `id-token`, so the action can't get the Claude app's
  token) after replacing the pull request's `.claude/`, `.mcp.json`, `CLAUDE.md`
  and `AGENTS.md` with `main`'s; `post_dispatched_review`, plain code from `main`
  on a fresh machine, posts the findings. A finding that can't be an inline
  thread fails the run, so it can't slip past the merge. Only dispatched review
  runs count toward a merge.
- **No preview for code no person approved.** The PR preview runs a PR's own
  code with the Cloudflare token once the PR is out of draft. When the workshop,
  or any other app rather than a person, marked it ready, `pr-preview.yml`'s
  guard skips the preview, also on later pushes.
- **Only `main`'s copy runs.** The gate refuses a dispatch on any other branch,
  so a Stratum change's branch can't run its own version of this workflow.
- Issue text, pull request text and comments are data to every role (README,
  "The rules every role follows").
- **The agents never hold the Stratum token.** It acts as its owner, and an
  agent with a shell reads things other people wrote, so it stays out of every
  machine an agent can reach:
  - In the foreman and role jobs, a small relay (`scripts/workshop-mcp-proxy.mjs`)
    starts first as its own system user, takes the token on stdin, listens on
    127.0.0.1 and forwards Stratum's `/mcp` endpoint and nothing else, adding
    the token. The agent's MCP config points at the relay with no credential.
  - Before Claude Code starts, the job removes the runner's sudo rights and stops
    Docker, and refuses to start the agent if sudo still works. Without root, the
    agent can't read another user's process memory or environment.
  - The plan and record steps, which use the token directly, run in jobs of
    their own on fresh machines. The agent jobs pass them only a plan and a
    usage file.

  The relay also limits which Stratum tools each role may call, whatever the
  agent's own settings say: the foreman can read, sync and manage issues; a
  builder, designer or tester can also work in a workspace and open, evaluate
  and promote changes; a reviewer can read and comment. No role can merge,
  review, reject, or touch organizations, teams or projects. The agent can't
  carry the token off and use it after the run.

## When something is wrong

- **Every run stops at the gate:** the run summary says why (hours, a switch, a
  pause issue, the missing secret).
- **A pull request never merges:** the merge pass's summary says what it waits
  on for each pull request.
- **A role run failed:** its job log has Claude Code's output; the task resumes
  next run. A task that keeps failing parks itself on its budget
  (`builder.md`), and the foreman reports it.
- **Cloudflare:** the agents have no Cloudflare credentials here. Deploys
  happen only in CI from `main`.

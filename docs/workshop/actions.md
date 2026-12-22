# The workshop in GitHub Actions

The workshop runs as a GitHub Actions workflow,
[`.github/workflows/workshop.yml`](../../.github/workflows/workshop.yml), that
Stratum's own Worker starts every hour, so it needs no chat session to start
anything. This page is its runbook: what it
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
| `WORKSHOP` | unset (off) | Exactly `on` lets runs go on, whether the Worker or a person started them. Unset or any other value stops them at the gate; a hand-started dry run still plans |
| `WORKSHOP_SLOTS` | 1 | Agent jobs per run (the ramp's slots). The work job's `max-parallel` is 2, so going past 2 also needs a workflow change |
| `WORKSHOP_DAILY_TASKS` | 2 | New tasks the workshop may start in a Central-time day. Resuming or reviewing an existing task doesn't count |
| `WORKSHOP_FOREMAN_MAX_TURNS`, `WORKSHOP_FOREMAN_BUDGET_USD` | 60, 3 | Caps on one foreman run |
| `WORKSHOP_MAX_TURNS`, `WORKSHOP_BUDGET_USD` | 200, 12 | Caps on one role run |

## Turning it off

- **Pause:** open a Stratum issue titled `workshop-pause: <reason>` (or label
  one `workshop-pause`), as the token's owner or one of their agents; a pause
  issue anyone else opens is ignored. The next run stops at the gate, merges
  included. Close it to resume.
- **Off:** unset the repository variable `WORKSHOP`, or set it to anything but
  `on`. This is the default, so the workshop does nothing until someone sets it
  to `on`.
- **Now:** cancel the running workflow run in the Actions tab. A role run
  stopped mid-task resumes from the issue, the change and the pull request next
  time.

## What a run does

Hourly from 8 AM to 8 PM Central. GitHub starts this repository's scheduled
runs hours late or not at all, so the workflow has no `schedule`: Stratum's own
Worker starts it, at half past each hour, with `workflow_dispatch` on `main`
(`src/services/workshop-dispatch.ts`, on while `WORKSHOP_DISPATCH_PROJECT` is
set in `wrangler.toml`; delete that line to stop it). `WORKSHOP_DISPATCH_WORKFLOW`
and `WORKSHOP_DISPATCH_REF` change the workflow file and branch it starts
(`workshop.yml` on `main` by default). It skips an hour while
the newest workshop run is still going or started under 45 minutes ago, and
uses a GitHub App token limited to this repository's Actions. Without that
setting nothing starts the workshop on its own. `workflow_dispatch` runs it any time, and
its **dry run** option runs the foreman but starts and merges nothing. One run
at a time: a run that is waiting is replaced by the next, never stacked.

1. **Gate** (`scripts/workshop.mjs`, no model): hours, the off switches, an open
   GitHub issue labelled `release-blocked` (no merges while it is open), today's
   scoreboard issue, and how many tasks today has started.
2. **Merge pass** (no model). First, an **accepted change with no pull request**,
   evaluated at its workspace's head, is promoted to a draft, when its description has a `Workshop: SI-<n>` line,
   its issue is an open, claimed workshop task, and the workshop token's own user
   or one of that user's agents opened both (SI-212). A builder run that stopped
   between acceptance and promotion no longer holds the slot until a resume run
   gets to it. When Stratum answers that only a person can promote it (a
   `.github/` or merge-protection change, or a workspace that is behind), the
   issue's status becomes `parked: needs a person: ...`, with a comment on the
   issue and a line on the scoreboard, so the slot is free (a later pass adds a scoreboard line that failed to write, and never repeats the issue comment, which carries a marker naming the change); a check Stratum
   couldn't make right now waits for the next pass. Then, for each open pull
   request from a `stratum/chg_*`
   branch whose body has a `Workshop: SI-<n>` line, whose issue is an open,
   claimed workshop task, and which touches nothing out of bounds:
   - a **draft** whose checks are all green (the four required checks,
     `stratum/evaluation`, and every other check) is marked ready, and the Claude
     Code review is started on it;
   - a **ready** pull request is squash-merged, pinned to its head commit, when
     every check is green, a Claude Code review has succeeded on that commit,
     no review requests changes, no review thread is
     unresolved and GitHub reports it mergeable. Its issue's status becomes
     `merged in PR #N` and the issue is closed;
   - a Claude Code review that failed on the head commit is started again. After
     two failures it waits three hours from the last one and tries again (a
     review fails every time while the Claude usage limit is reached), and after
     six failures the pull request is left for a person. A run that stopped at
     the review's daily cap reviewed nothing, so it isn't counted as a failure:
     the pull request waits until the cap resets at 00:00 UTC, and the next
     pass starts the review again;
   - anything else waits, or is left for a builder to fix (the foreman resumes
     it).

   After a merge it starts `CI - Main Branch` (`ci.yml`), which deploys. Each
   pass also catches up on what an earlier one couldn't finish: it starts
   `ci.yml` if `main`'s head has no run, and closes the issue of a recently
   merged workshop pull request that is still open.
3. **Foreman**: Claude Code with `foreman.md`. Triage, contracts, and a plan.
4. **Plan** (no model): keeps the assignments that fit the slots and the day's
   cap, checks each against its issue, and logs each new task on the
   scoreboard before it starts. A new task is dropped when someone outside the
   workshop has its issue (the `builder-claimed` label, or an open change or
   pull request naming it), or when the issue was filed under an hour ago
   (`COOLING_OFF_MINUTES`), so whoever filed it can take it first.
5. **Work**: one job per assignment, Claude Code in its role
   (`roles/<role>.md`). A builder, designer or tester job checks the issue
   again (SI-338): its Stratum relay won't start, so the agent doesn't either,
   when the issue has been labelled `builder-claimed` or has an open change
   from outside the workshop since the plan, and it checks once more before
   each change it creates or updates and before it opens the pull request. A
   failed check counts as taken. A task stopped this way opens nothing, and
   gets one `workshop-skipped: SI-<n> (taken outside the workshop: ...) · for
   <id>` line on the scoreboard, which gives back its start so the day's cap
   isn't used up. The line names the started line it gives back, so two relays
   that write for the same start give it back once (SI-346). The relay sees Stratum only: a pull request opened on GitHub directly
   is seen by the plan's check alone.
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
  taken as clean (after the cap resets, for a run stopped at the cap). The dispatched review posts its findings
  as github-actions[bot], not the Claude app, because the action only starts its
  inline-comment tool on a `pull_request` event;
- the pull request preview doesn't run on these pull requests (its guard also
  skips later pushes; see Guardrails).
  Stratum Review (a GitHub App, not a workflow) still does. CodeRabbit no
  longer reviews this repository (retired Dec 12, 2026, Stratum issue #162).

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
  CodeRabbit request for changes left from before its retirement, the foreman's soak ledger) goes in its final
  answer, and the "After the agents" job, which runs no model, makes it after
  checking it: only from an agent with an issue of its own (the foreman's
  only GitHub write is its soak ledger), only on the open workshop pull request for that issue, a reply or thread only on that pull request, a review only on its
  current head and only as a comment, a dismissal only of CodeRabbit's request
  for changes made on an older commit than the head (a request on the current
  commit is an active review, so it stays), a resolved thread only if a review bot started it (a person's
  thread, anyone's on this public repository, holds the merge until a person
  resolves it), and a Claude Code or github-actions finding only once GitHub
  marks it outdated (the code under it changed); the thread's first comment
  must come from a GitHub bot account, not a person named like one; at most 50 writes per run with
  the soak ledger counted. Whose writes they are comes from the artifact's
  name, which the workflow sets, and only the artifacts this run's plan expects
  are read.
- **Nothing shaped like a credential leaves an agent's machine through the
  workshop's own channels.** The "After the agents" job refuses any GitHub write
  with a field that carries a Claude, Stratum, GitHub or bearer token, as
  written or once decoded (hex, base64, percent-encoding, spelled out one
  character at a time, or with zero-width characters in it). It then reads the
  whole run's writes together, so a token split across several writes is seen,
  and looks for any 12-character piece of the Claude and Stratum tokens it
  holds only to compare against (pieces of the secret part: the first 10
  letters and digits, a token's well-known prefix, are left out so ordinary
  text about token formats doesn't trip it). If it finds either, it posts none
  of the run's writes and fails. Pieces shorter than 12 can still get past,
  which is why the agents' GitHub token is read-only and the Claude token is
  kept out of their reach. The agents' own GitHub token isn't among the pieces
  checked: GitHub ends a job's token when the job finishes, and this job runs
  only after every agent job has finished, so by the time anything is posted
  that token no longer works. The foreman's report and soak ledger have such text
  replaced with `[redacted]`, or are withheld when it is still there once
  decoded;
  the usage artifact is redacted before upload (anyone signed in to GitHub can
  download this repository's artifacts) and only `.png` screenshots are
  uploaded, only from the designer; and the Stratum relay refuses any call or
  message that carries one, and any MCP header that isn't in its expected
  shape, except a commit's file contents, which Stratum's own secret scan
  checks (so test fixtures can land), and the answer to a builder's request
  for its own workspace's git remote, which carries that one workspace's
  short-lived push credential (see Known limits). GitHub
  masks secrets in logs, not in what its API posts. These filter known shapes;
  the sandbox and the outbound limit below are what keep the token itself out
  of reach.
- **The dispatched Claude Code review splits reading from writing.** Its
  `review_dispatched` job runs the model over the pull request's code with a
  read-only token (no `id-token`, so the action can't get the Claude app's
  token) after replacing the pull request's `.claude/`, `.mcp.json`, `CLAUDE.md`
  and `AGENTS.md` with `main`'s; `post_dispatched_review`, plain code from `main`
  on a fresh machine, posts the findings. A finding that can't be an inline
  thread fails the run, so it can't slip past the merge, and so does a run that
  doesn't review: the review must answer `reviewed: true`, so a review that
  decides to skip (because of earlier comments, say) fails instead of reading
  as "no issues found", and a run for a commit the pull request moved past
  fails too. Only dispatched review runs count toward a merge. Its findings are
  redacted before they are posted.
- **No preview runs a PR's code.** PR previews are off, so `pr-preview.yml`
  never runs a PR's code with the Cloudflare token, whoever marked it ready.
- **Agents see only trusted words.** The intake job (plain code) lists the
  open Stratum issues opened by the project's owner (the token's user) or the
  agents they own, the workflow's own scoreboard comments, GitHub issues a
  member opened (`OWNER`, `MEMBER` or `COLLABORATOR`) or labelled `workshop`
  (no issue form applies that label, and only members can add labels), and the
  workshop pull requests' state. An outsider's labelled issue
  that was edited after the label went on shows only a placeholder title and
  no body. The foreman reads that file and has no `gh api`. The relay lets the
  foreman open only the listed Stratum issues, and each role run only its own
  issue and the scoreboard; it refuses listing issues, reading issue or change
  comments and the activity feed, which anyone can write, and any call aimed
  at another Stratum project. The plan check also drops an assignment whose
  issue someone else opened, and one that names a pull request other than its
  issue's own open workshop pull request (a fork's included). A builder resuming a pull request reads a
  feedback file (plain code) with the reviews and threads from members and
  review bots, cut off at the first reply from someone outside the project (a
  bot answering that reply would carry their words in); an outsider's thread
  is listed by id only, and holds the merge until a person resolves it. The
  workshop reviewer reads the same file.
- **Outbound traffic is limited.** Every agent job (and the dispatched review)
  starts with Harden-Runner in block mode: only the model API and Claude Code's
  installer, GitHub and its artifact storage, npm, Node, Ubuntu's package
  mirror, Stratum and, for the designer, Playwright's browser download. A host
  outside the list is dropped and named in the job's Harden-Runner insights;
  add it to the list in a change if a job needs it. A builder's shell can
  still reach GitHub's API with the job's read-only token.
- **Commands can't read the Claude token.** Claude Code runs each shell command
  with secrets scrubbed from its environment and, with bubblewrap installed
  before sudo is dropped, in its own process namespace
  (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`). The job checks that bubblewrap can make
  that namespace and fails if it can't, rather than run the agent without it.
  Claude Code's own file tools run outside that sandbox, so every agent job
  denies them `/proc` and `/sys`, where the process environment is. The foreman
  has no shell at all.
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
  - Dependencies are installed only after that, as the unprivileged runner
    user, with `npm ci --ignore-scripts`; only the packages the job names
    (`@biomejs/biome`, `esbuild`, `workerd`) run their install scripts, through
    `npm rebuild`. No package's install script runs with root or before the
    relay is in place.
  - The plan and record steps, which use the token directly, run in jobs of
    their own on fresh machines. The agent jobs pass them only a plan and a
    usage file.

  The relay also limits which Stratum tools each role may call, whatever the
  agent's own settings say: the foreman can read, sync and manage issues; a
  builder, designer or tester can also work in a workspace and open, evaluate
  and promote changes; a reviewer can read and comment. No role can merge,
  review, reject, or touch organizations, teams or projects. The agent can't
  carry the token off and use it after the run.

## Known limits

These are open, and each is a follow-up rather than a reason to keep the
workshop off:

- Anything an agent writes through the relay is authored as the token's owner,
  so the next run's intake trusts it. One successful prompt injection in a run
  can create a contracted issue that later runs build. The out-of-bounds list,
  Stratum's gates and the review still apply to what gets built.
- A builder asks Stratum for its workspace's git remote, which carries a push
  credential for that workspace. It reaches only that workspace, and Stratum's
  gates still decide what can be promoted.
- An agent with a shell can edit the job's copy of an action and so upload an
  artifact under another assignment's name before that job does. The record
  job only acts on the open workshop pull request each name points to.
- The allowed hosts accept credentials an attacker brings (their own GitHub,
  npm or Stratum token in injected text); the outbound limit stops traffic to
  other hosts, not to these.
- An outsider's request for changes or unresolved thread holds a merge until a
  person clears it. That fails safe.
- The first run is the proof for the outbound list and the sandbox: watch the
  Harden-Runner insights for a blocked host a job needed (Bun's installer may
  need `bun.sh`), and check the agent can still run `gh` with the environment
  scrubbed.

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

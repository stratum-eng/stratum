# AGENTS.md

Guidance for AI coding agents (and the humans reviewing them) working in this repository.
Stratum treats agents as first-class contributors — this file is the contract.

## What this project is

Stratum is the open-source, agent-first code forge, built on Cloudflare
Workers (Hono), Durable Objects (SQLite), D1, KV, R2, Queues, and Cloudflare Artifacts for
serverless Git. The web UI is **server-rendered JSX**: every page must work with JavaScript
disabled. A few inline scripts exist purely as progressive enhancement — never add a
client-side framework or a build step.

**The one exception is product analytics**, which loads PostHog's SDK in the browser. It has
**two** bootstraps, and an audit that reads only the first has read half of it:
`src/analytics/web-snippet.ts` for the app, which redacts every URL, title and element it
sends, and an inline one in `website/astro.config.mjs` for the docs site, which does not — docs
URLs are public content, and which page someone read is the whole question there. It is bound by the rule it is an exception to: no framework, no
build step, no application content or behaviour rendered or gated by it, and every page still
works with it blocked or absent. (The script itself is of course rendered, and gated on
`POSTHOG_PUBLIC_KEY` — that is the exception. What must never depend on it is anything a user
came here to do.) Two things earned the exception and are the terms of keeping it. The bundle is
**version-pinned and served from our own origin**, so third-party code cannot change size or
behaviour in a release nobody here chose — an unpinned CDN script on pages that render private
repositories under an authenticated session is the risk this rule exists to prevent, and
"it's only analytics" is not an answer to it. And it is **off unless switched on**, separately from
server-side telemetry: in the app that means a `POSTHOG_PUBLIC_KEY` plus the `browser-analytics`
runtime flag switched on (SI-188, SI-264): by `BROWSER_ANALYTICS = "on"` in `wrangler.toml`, a reviewed
change, or by the instance administrator's audited flip at `/admin/flags`, recorded as `flag.changed`
(docs/developer/feature-flags.md), never by a value passed at deploy time; and on the docs site the key alone, so a self-hoster never gets browser JavaScript
they did not ask for. Do not widen this into a precedent for shipping client-side JS
generally: the next thing that wants to be an exception needs its own argument, not this one.

## How changes reach `main`: through Stratum

This repository is developed on Stratum itself, in layer mode (tracker #423). The project is
`@stratum/stratum` on `https://app.usestratum.dev`. GitHub (`stratum-eng/stratum`) is still where
`main` lives and where pull requests are reviewed and merged, but **Stratum opens those pull
requests. Do not open one yourself, and do not push a branch to GitHub** (`gh pr create`,
`git push origin`). Every change goes this way, with the Stratum MCP tools:

1. **Sync first.** `stratum_sync_project`, then `stratum_get_sync_status` until it has finished.
   A merge to `main` on GitHub syncs the project by itself (the push webhook queues a sync within
   seconds; only the scheduled auto-sync is off), but a workspace forked before that sync finishes
   is evaluated against the old base. So sync anyway, above all when a merge has just landed.
2. **Fork a workspace**: `stratum_create_workspace`. Work in a local git worktree as usual, then
   push it with the remote and short-lived token from `stratum_workspace_remote`
   (`git push <remote> HEAD:main`). That token is a secret: never write it to a file or a commit.

   **No git credential (a channel agent, or Actions)? Send the diff instead** (Stratum issue
   #138). Make your commits locally, then send the whole `git diff --binary <fork point>` as
   `stratum_commit`'s `diff`, with `base` set to that fork point and `sha256` to the diff's hash
   (`git diff --binary <fork point> | sha256sum`), and `files: {}`. One call lands every new,
   changed, deleted and renamed file, mode change and binary patch, and refuses a stale base, a
   hash mismatch or a bad hunk by file, hunk and line. Check `landed.tree` against
   `git write-tree`. For the next commit to the same workspace, diff against your previous local
   commit and pass that `landed.tree` as `base`. A diff over about 256 KB goes in parts: split
   it (`split -b 900k`), send each part with `stratum_commit_part` and its sha256, then call
   `stratum_commit` with `upload`, `parts`, the whole diff's `sha256` and `base`. A git bundle
   (`git bundle create <file> <workspace head>..HEAD`, sent as base64 parts with
   `kind: "bundle"`) keeps your commits, and lands fast-forward only. For a large generated
   file, such as a regenerated lockfile, send a bundle rather than a diff: it holds the file
   as a compressed delta against the workspace's copy, often a tenth of the diff's size (a
   300 KB lockfile diff came to 37 KB of bundle base64). Check its size with `wc -c` first.

   **Before you push, if you changed anything under `docs/user-guide/` or `docs/api/`, run
   `cd website && npm run sync:guides` and commit the regenerated pages** under
   `website/src/content/docs/`. The docs check fails without them, and each miss costs a full CI
   round (Stratum issue #69 will generate them at build time instead).

   **Run `npm run precheck` just before each push.** It runs the Docs & Changelog rules, the
   docs-site mirror checks and Stratum's secret scan on your working tree and names the fix for
   each failure, so a miss costs seconds instead of a CI round. If the change description will
   carry a `No docs needed:` or `No changelog:` line, pass it with `--body-file <path>` (or the
   `PR_BODY` variable). In tests, build token-shaped values with `fakeCredential()` from
   `tests/helpers/fake-credential.ts`: the secret scan has no exemptions, so a literal blocks every
   change that adds or copies it (Stratum issue #79).

   **If the push is rejected as non-fast-forward**, the workspace's `main` has commits yours lacks,
   usually because the project synced a newer `main` before you forked. Fetch the workspace remote,
   rebase onto it (`git fetch <remote> main && git rebase FETCH_HEAD`), and push again. Don't
   force-push a workspace: it drops what is already there.
3. **Open a change**: `stratum_create_change`, with a `title` and a `description` (they become
   the pull request's). Poll `stratum_get_change` until its status leaves `evaluating`. On
   `needs_changes`, fix, push to the workspace again, and `stratum_evaluate_change`.
   **After the forge mode cutover** (`docs/developer/forge-mode-cutover.md`), this project merges
   in Stratum: its push mirror is on, `stratum_get_change` answers `mergeIn: "stratum"`, and every
   promote is refused with `409 PUSH_MIRROR_ENABLED`. Then skip step 4 and the pull request steps
   after it. Wait until the change is `accepted`, `reviewPending` is false and its required checks
   (`stratum_list_checks`) have passed, then tell your person it is ready to merge on the change
   page. Agent credentials can't merge. Until the cutover, `mergeIn` is `"github"` and the steps
   below hold.
4. **Promote** an `accepted` change: `stratum_promote_change`. That pushes the branch
   `stratum/<change id>` to GitHub and opens the pull request, as a draft, with the change's
   title and description (see "Commit & PR conventions" for what they should say). The pull
   request is opened as the person promoting if they have connected GitHub under Settings, and
   as the Stratum app otherwise; review tools may skip one opened by the app. If it answers
   "try promoting again in …" (`PROMOTION_CHECK_UNAVAILABLE`), Stratum could not read the
   repositories to check the change: wait as long as it says (30 seconds if it names no wait),
   then promote again. It says nothing
   about the change, so don't hand the change to a person for it; if it keeps happening, say
   so to the person you are working for.

   **If only a person can promote it** (promotion answers `PROMOTION_NEEDS_PERSON` because the
   change edits `.github/` or the merge-protection config, or because GitHub's `.github/` could
   not be checked), the full local suite must pass first: `npm run typecheck`, `npm run lint`,
   `npm test` and `npm run precheck`, all on the workspace's tip. When you already know the change
   needs a person (it edits `.github/` or the merge-protection config), run them **before** you
   try to promote: the refusal records the change as waiting and emails the person at once, so
   they may promote it before checks you run afterwards finish. Every failed CI round on such a
   change costs a person another promotion, so it should reach them once. One refusal is not a
   hand-over: if it says the workspace's `.github/` differs and your
   change doesn't edit `.github/`, the workspace is behind the project. Bring it up to date with
   `stratum_update_workspace` as step 7 describes (it merges `main` on the server and evaluates
   the change again), then promote again once it is `accepted`. Don't rebuild the change in a new
   workspace.
5. **Review, CI and merge happen on that pull request**, as before. **Before merging, let the
   review bots finish on the head commit, then read what they found** (Stratum issue #70). Green
   required checks are not enough: the bots are not required checks, and a finding that lands
   after the merge needs a follow-up pull request.
   - **Stratum Review is the one that must have run.** Its review and the `stratum/evaluation`
     status must be on the current head SHA. CodeRabbit no longer reviews this repository (its
     subscription ended Dec 12, 2026, Stratum issue #162): don't wait for it. Its threads left
     open on older pull requests still count, like any other finding.
   - **Claude Code review: wait only while a run is in progress.** It is running if
     `gh api "repos/stratum-eng/stratum/actions/workflows/claude-review.yml/runs?status=in_progress"`
     or the same with `status=queued` lists a run for the pull request's branch (read
     `workflow_runs`; the `total_count` beside it can be stale). If it is capped, rate-limited or
     out of runs, or finished green without posting a review (its daily cap, its 20-minute
     timeout and an expired token all do this; a finished review always leaves a "Claude Code
     review" summary comment, "No problems found." when it raised nothing), say so in one
     comment on the pull request and go ahead. Don't hold the merge for a bot that will not run.

   Then read every finding any bot posted (review threads, review bodies and summary comments),
   and fix or answer each real one before you merge. A finding on an older commit still counts
   if the code it points at is unchanged.

   **Review rounds** (Stratum issue #145): fix minor and nit findings (wording, style) in the same
   round when it is cheap, but never re-evaluate only for one. After two review rounds on a change,
   file the minor and nit findings still open as one follow-up issue, answer each of their threads
   with "tracked in SI-N" and resolve it, then merge. Blocker and major findings, and anything
   security-related, still get fixed before merge. Stratum Review lists minor and nit findings in
   its review's text ("Smaller points") rather than as threads, so most leave nothing to resolve.

   **A person may promote the change while you are still working on it.** A push to the workspace
   doesn't move the pull request, so read the change (`stratum_get_change`) before each push; if it
   is `promoted`, re-evaluate and promote it again after the push (or ask the person to, where
   only a person can promote it). A push to a promoted change's workspace also says so in its
   output, as `remote:` lines naming the pull request and who promoted it (Stratum issue #100).
6. **Follow-up commits go the same way.** To answer review or a failing check, commit the fix to
   the change's workspace, push it, `stratum_evaluate_change`, and once the change is `accepted`
   again, `stratum_promote_change`: that pushes the new revision to the same pull request. A
   promoted change can be re-evaluated (Stratum issue #2), so the fix passes the gates before it is
   published. Promoting again force-pushes the workspace's tip over `stratum/<change id>`, so
   first fetch that branch and base the fix on it: a commit that is on the branch but not in the
   workspace is removed from the pull request. A change that was never promoted (a first attempt
   that was refused, say) has no such branch yet; skip this check then.
7. **When the pull request conflicts with `main`, fix it in place**, not as a new change and pull
   request (Stratum issue #56): a new one loses the review history and runs every gate again. Bring
   the change's workspace up to date with `main`.

   **The short way: `stratum_update_workspace`** (Stratum issue #132). After
   `stratum_sync_project` has finished, it merges the project's `main` into the workspace on the
   server (a merge commit, never a rebase) and evaluates the change again; poll
   `stratum_get_change`, and once it is `accepted`, `stratum_promote_change` sends the new
   revision to the same pull request. It needs no checkout, no push and no git credential (only your
   usual Stratum connection), so it works from
   an environment without secrets. On a conflict it changes nothing and names the clashing files:
   make each one match `main` with `stratum_commit`, update again, then re-apply your edits to
   those files in a new commit. The steps below are the same thing done by hand in a local
   checkout, for when you would rather resolve a conflict with git:
   1. `stratum_sync_project`, then `stratum_get_sync_status` until it has finished, and note its
      `lastSyncedCommit`. The project has to hold the `main` you merge, or the evaluation diffs
      against the older base and `main`'s newer commits read as part of your change.
   2. In your local checkout, start from the workspace's tip:
      `git fetch <remote> main && git checkout -B <your branch> FETCH_HEAD` (a fetch alone leaves
      the checkout where it was). Then check it holds everything on the pull request:
      `git fetch origin stratum/<change id> && git merge-base --is-ancestor FETCH_HEAD HEAD`. If
      it doesn't, merge that branch in first, as step 6 says. If the change was never promoted,
      that branch doesn't exist yet: skip the check.
   3. Merge `main` (`git fetch origin main && git merge FETCH_HEAD`), with `FETCH_HEAD` equal to
      that `lastSyncedCommit`; if GitHub's `main` is ahead of it, sync again first. Resolve the
      conflicts and run the checks you would for any commit.
   4. Push to the workspace (`git push <remote> HEAD:main`). The merge commit extends its tip, so no
      force-push is needed, and the pull request's review threads stay on their commits.
   5. `stratum_evaluate_change`; once it is `accepted`, `stratum_promote_change`. The same pull
      request gets the new revision. Its AI review reads the whole change again: after a merge
      from the project it can't review only the new commits.

   Prefer the merge to a rebase. The pull request is squash-merged, so the merge commit never
   reaches `main`, and a rebase would need a force-push to the workspace that step 2 warns
   against.

The connection must act as a person (`stratum_whoami` reports `actingAs: "user"`) for steps 1
and 4, and to re-evaluate in step 3; an agent-bound connection is refused there.

What still needs GitHub directly, because the Stratum MCP tools do not do it yet. `gh` is fine
for these and only these:

- reading a pull request's CI results and review comments, and replying on review threads;
- marking a draft pull request ready, and merging it. Both are a person's decision: do them when
  the person you are working for has asked, not as a routine last step;
- the release pull request, which Release Autopilot opens;
- a pull request that was opened on GitHub before this rule: finish it where it is.

**Issues and their labels** go through the MCP tools too. `stratum_create_issue` takes `labels`
(a list); on `stratum_update_issue`, `labels` replaces the whole set while `add_labels` and
`remove_labels` change only the names they give, in one atomic write, never both at once; and
`stratum_list_issues` filters by one `label`. `stratum_get_issue`, `stratum_comment_issue` and
`stratum_list_issue_comments` read one issue and its discussion. Setting labels needs a user
credential with write access; agent tokens are refused.

**A tool or argument that this file or the docs name, but your tool list lacks, means your
connection predates the last deploy**, not that Stratum can't do it: an MCP client keeps the tool
list it got when it connected. The same goes for a list argument refused as "got a string".
Reconnect the Stratum MCP server, or start a new session, before deciding it can't be done
(Stratum issue #80). To check at the start of a session: the end of `stratum_whoami`'s
description names your list's version, and its result's `toolList.version` is the server's; if
they differ, your list is stale. Some clients reuse a list across new sessions (issue #116).

If Stratum itself is what is broken (a change will not evaluate, the project will not sync), say
so to the person you are working for before going around it, and fix Stratum in the same piece of
work where you can. Anything else that made you leave Stratum is a finding: add it to
`docs/developer/dogfooding-friction-log.md`.

## Repository layout

| Path | What it is |
|------|------------|
| `src/` | The Worker: routes, middleware, storage, queue consumers, evaluation engine, UI, and the remote MCP server (`src/mcp/`, served at `/mcp`) |
| `cli/` | `@stratum-eng/cli` — standalone publishable package |
| `agent/` | `@stratum-eng/agent` — reference agent, standalone publishable package |
| `ci-executor/` | The first-party CI executor — a **separate Worker** with its own `package.json`, Wrangler config, tests and container image (`docs/adr/012-ci-executor-runtime.md`). Not published; AGPL like the server. It runs unreviewed code, so it must never gain a binding to D1, KV, Artifacts or the main Worker |
| `tests/` | Vitest suites: unit (`tests/*.test.ts`), `tests/integration/`, `tests/smoke/` |
| `migrations/` | D1 SQL migrations |
| `docs/` | User, API, developer docs, ADRs (`docs/adr/`), and runbooks (`docs/runbooks/`) |
| `scripts/` | Benchmark and operational scripts |
| `website/` | Docs site (own build; deployed by `docs.yml` on every push to `main` that touches it — `deploy-docs.yml` is the manual redeploy). Its guide and reference pages are **generated** from `docs/` by `website/scripts/mirror-docs.mjs` — edit `docs/`, not `website/src/content/docs/`. Its header is **generated** from the app's, by `website/scripts/mirror-header.mjs` — edit `src/ui/nav-css.ts`, not `website/src/styles/header.css` |

## Commands

Run from the repo root unless noted. `cli/`, `agent/` and `ci-executor/` have their own `package.json`.

```bash
npm install          # install deps
npm run dev          # local dev server at http://localhost:8787
npm test             # full unit suite (vitest run)
npm run test:coverage  # with coverage; thresholds enforced in vitest.config.ts
npm run test:integration  # tests/integration/
npm run typecheck    # tsc --noEmit
npm run lint         # biome check src tests
npm run lint:fix     # biome check --write src tests
npm run precheck     # docs, changelog, mirror and secret-scan checks on your diff; run before each push
npm run release:check   # validate CHANGELOG.md against package.json
npm run release:pr      # cut a release by hand, only when asked; Autopilot normally does this daily
```

`npm run test:smoke` hits a **live deployed instance** (set `STAGING_URL` + `TEST_AUTH_TOKEN`);
it is network-dependent and not part of the offline gate.

## Quality gates (must pass before a PR is mergeable)

CI (`pr-checks.yml`) runs **lint, typecheck, unit tests, and the `cli/`/`agent/`/`ci-executor/`
package suites in parallel**, then integration tests. It deliberately deploys nothing —
staging and production deploy only from `ci.yml` on `main`. PRs get no preview: previews are off,
so no preview runs a PR's code with a Cloudflare token (`pr-preview.yml` only deletes old previews).
Mirror lint → typecheck → test locally before pushing to a workspace: passing Stratum's evaluation gates
does not mean this suite passes.

1. **Typecheck and tests must pass.** Never comment out, skip, or `.skip` a test to get green.
2. **Run lint last.** Biome autofixes formatting — running it before you finish editing just
   creates churn. Fix all lint errors; zero warnings tolerated in CI. Write with
   `npm run lint:fix` or Biome on the files you changed, never `biome check --write` on the repo
   root or `docs/`: it reformats files that other tools own. `docs/design/` is excluded in
   `biome.json` for that reason, because the token files are laid out for the design-tokens test
   (Stratum issue #107).
3. **No `any`.** `noExplicitAny` is an error. Use `Result`/typed unions (`src/utils/result.ts`).
4. **Coverage is a ratchet.** Thresholds in `vitest.config.ts` are a floor — raise them as
   coverage improves, never lower them to make a build pass.

## Conventions

- **TypeScript strict**, double quotes, 2-space indent, trailing commas, semicolons (Biome enforces).
- **Errors are values.** Prefer the `Result` type over throwing across module boundaries; never
  silently swallow an error — log it (see `src/utils/logger.ts`).
- **Comments explain *why*, not *what*.** Add one only for a non-obvious constraint, invariant, or
  workaround. JSDoc on public APIs is welcome.
- **Server-rendered only.** Do not introduce client-side JS into the UI. The single
  exception, its terms, and why it is not a precedent are described under "What this project
  is" above.
- **Every user-visible change gets a changelog entry**, in the same PR: add one new file under
  `changelog.d/` (see `changelog.d/README.md`) rather than editing `CHANGELOG.md`'s `Unreleased`
  section directly — two PRs editing `Unreleased` at once is the single most common source of PR
  conflicts in this repo, and two PRs adding two different files can't collide. Use a Keep a
  Changelog group heading; that text ships verbatim as release notes, and `release:prepare` infers
  the version bump from which groups are present across all fragments (`docs/developer/releasing.md`).
- **The "Docs & Changelog" PR check enforces this rule and the docs rule below.** A change under
  `src/`, `cli/src/`, `agent/src/` or `migrations/` needs a `changelog.d/` fragment, and a change to
  API routes, MCP, the evaluator or the CLI also needs `docs/user-guide/` or `docs/api/` updated.
  When one genuinely isn't needed, put `No docs needed: <why>` or `No changelog: <why>` on its own
  line in the PR description. The reason is the audit trail, so make it specific.
  `scripts/pr-docs.ts` holds the exact rules.
- **A change to user-facing config, API shape, or evaluator/policy behavior also updates the public
  docs** (`docs.usestratum.dev`) in the same PR — not just `CHANGELOG.md`. What a self-hoster or
  agent operator reads to configure `.stratum/policy.yaml` or use the API is what must not go
  stale. The published pages are **generated**, so edit the canonical copy under `docs/user-guide/`
  or `docs/api/`, then `cd website && npm run sync:guides` and commit the regenerated mirrors —
  a direct edit to `website/src/content/docs/` is overwritten by the next sync. The rest of `docs/`
  (`developer/`, `adr/`, `runbooks/`) stays internal. This no longer goes stale silently:
  `docs.yml` watches `docs/**` and fails CI on drift via `npm run check:guides`.
- Highlight.js / type gotchas and the full ship flow live in `docs/developer/`.

## Design rules (UI changes)

Every change that renders HTML (`src/ui/`, `src/routes/*.tsx`, `website/`) follows
[`docs/design/DESIGN.md`](docs/design/DESIGN.md). It is not optional and not a
style preference: a UI change that breaks it is a bug, the same as a failing test.

- **Read `docs/design/DESIGN.md` before writing UI.** Use its tokens
  (`docs/design/tokens.css`, generated from `docs/design/stratum.tokens.json`)
  for every color, font size, spacing, radius, shadow and duration. No raw hex,
  no one-off sizes, no inline `style=`.
- **Run `docs/design/REVIEW_CHECKLIST.md` on your own diff** before opening the
  change, and fix every failure. Section A is mechanical: run `npm run ui:check`
  and paste its output ("clean" is the goal) into the PR description.
- **Attach screenshots** of each changed screen at 390px and 1366px wide.
- **If the design file is wrong or missing a case, change it in the same PR**
  and say why. Don't work around it silently.
- Reviewers (human or agent) block on checklist sections A–C.

## Operational rules (do not violate)

- **Benchmarks and write-heavy load tests run against STAGING only.** A production token must
  never be used for throughput/load testing.
- **`REPO_DO_ENABLED` is a kill switch** — `true` on staging, `false` in production. Respect it
  when touching the Durable-Object hot-index / merge paths.
- Secrets live in `.dev.vars` (gitignored) and Wrangler secrets — never commit credentials.

## Security (every change, every reviewer)

Stratum is a public, multi-tenant forge, so every change gets a security pass, written or
reviewed. The checklist is [`.stratum/review.md`](.stratum/review.md) (the same text Stratum
Review follows): authorization on every route and MCP tool, authentication and session handling,
injection (SQL, git arguments, paths), HTML and Markdown escaping, SSRF on user-supplied URLs,
secrets, workflow triggers and token scopes. Reviewers (human or agent) flag a breach with the
line, how it is reached and a severity.

- **The Security workflow must pass**: `npm run security:audit` (high or critical npm advisories
  in any lockfile) and the gitleaks secret scan (`.gitleaks.toml`). CodeQL (`codeql.yml`) reports
  code flaws to the Security tab. Runbook: `docs/runbooks/security-checks.md`.
- **Fix a vulnerable dependency; don't allow it.** An entry in `.github/audit-allowlist.json` is
  for an advisory that does not reach us, with the reason and a date at most 120 days out.
- **A suspected vulnerability in Stratum itself is never a public issue, PR description or
  commit message.** Follow `SECURITY.md`, and keep the fix's description to what it changes.

## Releasing

Releases cut themselves: Release Autopilot runs daily and needs only the changelog fragment
in your PR (`docs/developer/releasing.md`). Don't run `release:pr` unless asked. Two things
do need attention:

- An open `release-blocked` issue means releases have stopped. Fix the cause it links to; don't
  merge a release PR by hand to get past a failed gate.
- A PR labelled `release-hold` announces breaking or removed behaviour and waits for a person.
  Don't merge it unless a person has told you to.

A release is finished when `gh release view vX.Y.Z` succeeds, not when a workflow run is green.

## Commit & PR conventions

- End every commit message with a `Co-Authored-By` trailer naming the model that actually
  wrote the change, e.g.:
  ```
  Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
  ```
- Commit or push only when asked; if on `main`, branch first. "Push" means to a Stratum
  workspace: see "How changes reach `main`" above.
- Keep PRs focused; describe what changed and how it was verified (which gates ran). The
  description is the change's `description` in Stratum.
- Every ready PR gets an automated review from `claude[bot]` (Claude Code review,
  `.github/workflows/claude-review.yml`) beside Stratum Review; see `docs/runbooks/ai-review.md`.
  Its findings are advisory, never a merge gate. PR-Agent and its `/review` comment commands were
  retired in December 2026.

## Licensing

- Two licenses, split by directory: `cli/` and `agent/` are **Apache-2.0**, everything else is
  **AGPL-3.0-or-later**, and the published agent skills under
  `website/public/.well-known/agent-skills/` are deliberately **MIT**. `LICENSING.md` is
  authoritative; don't restate the terms elsewhere.
- The `license: "MIT"` strings in `src/templates/index.ts` are scaffolding for projects *users*
  create through Stratum. They are not Stratum's license — leave them alone.
- `STRATUM_SOURCE_URL` in `src/version.ts` is what the page footer offers under AGPL §13. It
  is a per-deployment constant, not a config knob; changing its meaning is a licensing change.
- A human contributor's PR needs the CLA checkbox (`CLA.md`) confirmed before it merges.

See `CONTRIBUTING.md` for the human-facing version of all of this.

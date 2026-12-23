# Forge mode cutover for @stratum/stratum

How to move merge authority for Stratum's own project, `@stratum/stratum`, from
GitHub to Stratum (SI-292). Today the project runs in layer mode: GitHub
(`stratum-eng/stratum`) is the source of truth, Stratum syncs from it, and
changes merge on GitHub as promoted pull requests. After this runbook, changes
merge in Stratum and GitHub `main` is a read-only
[push mirror](../user-guide/push-mirror.md) that only Stratum's GitHub App can
push to.

Every step says what to do, how to check it worked, and how to undo it. Undo
steps run in reverse order: see [Rolling back the whole cutover](#rolling-back-the-whole-cutover).

### What runs where after the switch

Decided by Jordan on Dec 16, 2026, taking the options that add no monthly
cost:

| Work | Before | After |
|---|---|---|
| Code, review, merges | GitHub pull requests | Stratum changes |
| Lint, type check, tests (`pr-checks.yml`) | GitHub Actions | GitHub Actions, on a draft pull request Stratum opens for each change, read back as Stratum checks (SI-301) |
| Dependency audit and secret scan (`security.yml`) | GitHub Actions | The same, read back the same way |
| Stratum's own CI executor for this project | Paused (`CI_CHECKS_PAUSED_PROJECTS` in `wrangler.toml`) | Still paused, and `.stratum/ci.yaml` is removed (step 0) |
| Staging and production deploys (`ci.yml`) | GitHub Actions, on each push to `main` | The same, started by the mirror's push of each Stratum merge |
| Docs site (`docs.yml`) | GitHub Actions, on push to `main` | The same |
| Pull request previews | Off since SI-170 (PR #904) | Off. No separate previews account. |
| Claude Code review (`claude-review.yml`) | Advisory, on pull requests marked ready | Not run. Stratum's checks pull requests stay drafts, which it skips, and Stratum's own AI review already runs on every change (SI-298). |

> **Status: not yet run.** The [cutover log](#cutover-log) is empty. Some steps
> cannot be completed with what is in the repository today. They are marked
> **Not possible yet**. Do not start the cutover until they can be done and this
> runbook is updated. Every gap is listed in
> [Gaps found while writing this](#gaps-found-while-writing-this).

## Before you start

Every box must be ticked before step 0 of the production cutover. The
[dry run on staging](#dry-run-on-staging) comes first: it needs the boxes above
"Also ready before the day" and the App permissions, and its result ticks the
last three boxes (the end-to-end checks pull request, deploys still running,
and the dry run itself). For the deploy box, the run that counts is production's
**CI - Main Branch**; the scratch repository's skipped deploy jobs don't block
the dry run.

`npm run cutover:check -- preflight` reads what it can of this list for you.
See [The check script](#the-check-script). Run it with the planned window, the
time step 0 starts as an ISO time with its zone and the hours you expect the
cutover to take, so it lists every scheduled job that would push, merge or
release during the cutover (SI-447):

```bash
npm run cutover:check -- preflight --project "$PROJECT" --repo "$REPO" \
  --stratum-url "$STRATUM_URL" --token-file "$STRATUM_AUTH" --window 2027-01-05T15:00:00Z/4
```

Pick a window with no `warn` line, or turn off what it names first. Step 1
turns off `RELEASE_AUTOPILOT` and `WORKSHOP`, but a window that starts before
step 1 has the jobs they stop still on.

- [ ] Jordan has given the Phase 2 go-ahead.
- [ ] Stratum runs on its own Cloudflare account (SI-170).
- [ ] `@stratum/stratum` is a pinned backup project and a restore drill has passed (SI-165). See the [backup and restore runbook](../runbooks/backup-restore.md).
- [ ] The [break-glass runbook](../runbooks/break-glass-self-hosting.md) has been rehearsed on staging, with a row in its rehearsal log (SI-164).
- [ ] Release Autopilot merges release changes in Stratum in forge mode (SI-316), and `STRATUM_API_TOKEN` is a person's API token with write access to `@stratum/stratum`, not an agent credential: an agent credential cannot merge.
- [ ] Dependency updates reach Stratum as changes, as [mirror pull requests](../user-guide/mirror-pull-requests.md). Dependabot's updates to manifests and lockfiles are imported without a person once the mirror's **Import dependency updates automatically** setting is on (SI-120, [Dependency updates](../user-guide/mirror-pull-requests.md#dependency-updates)); decide whether to turn it on at step 6.

Also ready before the day, found while writing this runbook:

- [ ] Stratum's GitHub App has **Contents: read and write** and **Workflows: read and write** on `stratum-eng/stratum`. Without Workflows, the mirror cannot push a merge that changes `.github/workflows/`.
- [ ] Stratum's GitHub App also has **Pull requests: read and write**, **Checks: read** and **Actions: read**, and receives the **Check run** and **Workflow run** events. Merges gate on GitHub Actions jobs read back through the App (SI-301): see [Checks from GitHub Actions](../user-guide/checks.md#checks-from-github-actions-forge-mode).
- [x] The `github_checks` configuration change has merged on GitHub (PR #911, Dec 17, 2026). It adds a `github_checks` entry to `.stratum/policy.yaml` for `Lint`, `Type Check`, `Unit Tests` and `Integration Tests` from `pr-checks.yml` and `Dependency audit` and `Secret scan` from `security.yml`, requires the first four through `merge.requiredChecks`, and runs every job in those two workflows on a read-only token. It is inert in layer mode, where GitHub's ruleset gates on the same jobs. It leaves `.stratum/ci.yaml` alone: that file comes out in step 0.
- [ ] The change that removes `.stratum/ci.yaml` is open in Stratum and `accepted`, ready for Jordan to promote in step 0.
- [ ] No `pull_request` workflow hands a deploy secret to code from the change. Every one of them runs on the draft pull requests Stratum opens. On Dec 16, after previews were turned off (SI-170, PR #904), these used repository secrets on `pull_request`: `docs.yml` (deploys only on push), `review-eval.yml` (skips drafts) and `claude-review.yml` (skips drafts and bot senders). `pr-preview.yml` no longer runs on `pull_request`. Check again on the day.
- [ ] A test change has gone through a draft checks pull request end to end in forge mode, on staging or a scratch project: `stratum/checks/<change id>` was pushed, the draft pull request ran `pr-checks.yml` and `security.yml`, the four required checks read `passed` on the change page, the change merged, and the checks pull request closed. The [dry run](#dry-run-on-staging) covers this if its project has the same `github_checks` entry.
- [ ] Deploys still run on GitHub Actions: **CI - Main Branch** (`ci.yml`) is enabled, and its latest run on `main` deployed staging and production. Nothing in this runbook turns it off.
- [ ] The [dry run on staging](#dry-run-on-staging) has passed, with a row in the cutover log.

### Who must be present

- **Jordan.** Step 0 needs his signed-in promote (it edits `.stratum/`) and a merge on GitHub. Steps 1, 4 and 6 need admin on the GitHub repository, and steps 1, 2, 5 and 7 need an admin of the `@stratum/stratum` project in Stratum (step 1 freezes merges there and step 7 lifts the freeze). Jordan is both.
- **A second maintainer with write access to the project.** The first change merged in step 7 needs an approval from someone other than its author: the author's own approval does not count toward `merge.requiredApprovals`. They approve on the change page, so they must pass the organization's sign-in rules there (a passkey where it requires a second factor, its single sign-on where it requires that, from an allowed network). `preflight` names who can.

### After the switch

For 30 days after step 7, every merge to `main` goes through Stratum and nothing
else. SI-167 tracks this. Record there any merge that had to happen another way,
for example a [break-glass resync](../runbooks/break-glass-self-hosting.md).

If the preflight's **Release token lifetime** line warned, the organization's
maximum token lifetime is shorter than those 30 days, so the
`STRATUM_API_TOKEN` made for releases expires inside them. Add the renewal
date it printed to SI-167's tracking, and renew the token by then (see
[Releases](#releases)), or releases stop at the merge.

What keeps running on GitHub, and needs watching there:

- **Checks.** Each change's `pr-checks.yml` and `security.yml` jobs run on a
  draft pull request from `stratum/checks/<change id>`, which Stratum closes
  after the merge. If a check stays `queued` on the change page after its job
  finished on GitHub, re-run it from the change page: that reads GitHub's
  results again.
- **Deploys.** Each mirror push to `main` starts **CI - Main Branch**, which
  deploys staging, then production, as before. Watch its runs on GitHub. The
  deploy-lag alert and `npm run is-live` keep working, because the GitHub build
  still stamps its commit.
- **Mirror alerts.** Two operational alerts in `OPS_ALERT_PROJECT` say when
  merges stop reaching GitHub (SI-332). **"Push mirror for @stratum/stratum has
  stopped pushing to GitHub"** opens when the mirror gives up after its retries
  or finds commits on GitHub that Stratum lacks; it names the reason, and for
  divergence points to the
  [break-glass runbook](../runbooks/break-glass-self-hosting.md). **"GitHub is
  behind Stratum for @stratum/stratum, so nothing is deploying"** opens when the
  deploy-lag check finds Stratum's `main` ahead of the mirror's last push for
  longer than `DEPLOY_LAG_MINUTES`. Both close themselves once the mirror pushes
  Stratum's head.
- **"Deployed to production" comments.** `ci.yml` still runs this step, but a
  Stratum merge has no merged pull request on GitHub, so it posts nothing.
  Stratum notes the deploy on the change page instead, within about five
  minutes of the deploy (SI-296).
- **Releases.** Release Autopilot merges each release change in Stratum
  (SI-316), and the mirror's push of that merge starts **Release**. The project
  requires an approval the release token's own does not count for, so each
  release waits for a maintainer to approve and merge it on its change page:
  see [Releases](#releases).
- **Workshop.** Stays off until it merges in Stratum: the merge pass for
  forge mode is built in the Workshop's own repository and waits to be merged
  there and called from this one (SI-297).

## Set up the shell

Use one shell for the whole cutover. Run ONE of the two blocks below, not
both. Nothing has a default, so a dry run cannot inherit production: the
instance, the project and the GitHub repository are all set together.

For the dry run, with the staging project and the scratch repository from
[Dry run on staging](#dry-run-on-staging). Replace both values in quotes
before running it:

```bash
STRATUM_URL=https://staging.app.usestratum.dev
PROJECT='@staging-namespace/scratch-project'
REPO='owner/scratch-repository'
```

For the cutover:

```bash
STRATUM_URL=https://app.usestratum.dev
PROJECT=@stratum/stratum
REPO=stratum-eng/stratum
```

Then:

```bash
: "${STRATUM_URL:?set STRATUM_URL first}" "${PROJECT:?set PROJECT first}" "${REPO:?set REPO first}"
case "$STRATUM_URL|$PROJECT|$REPO" in
  https://app.usestratum.dev\|@stratum/stratum\|stratum-eng/stratum) echo "PRODUCTION cutover" ;;
  https://staging.app.usestratum.dev\|*) [ "$REPO" != stratum-eng/stratum ] && [ "$PROJECT" != @stratum/stratum ] \
    && echo "Staging dry run on $PROJECT and $REPO" || echo "STOP: the dry run must not use production's project or repository" ;;
  *) echo "STOP: instance, project and repository don't match one of the two blocks" ;;
esac
# Jordan's personal Stratum API token with the read_write scope. Read it
# without typing it on a command line, and keep it out of every command's
# arguments too: curl reads the header from a file only this account can read
# (printf is a shell builtin, so the token never reaches a process list).
read -rs STRATUM_TOKEN
STRATUM_AUTH=$(mktemp) && chmod 600 "$STRATUM_AUTH"
printf 'header = "Authorization: Bearer %s"\n' "$STRATUM_TOKEN" > "$STRATUM_AUTH"
unset STRATUM_TOKEN
trap 'rm -f "$STRATUM_AUTH"' EXIT
```

If the check printed STOP, set the three values again before going on.
Every `curl` below passes `-K "$STRATUM_AUTH"` for that header.

`gh` must be signed in as Jordan. Every `gh` command below runs with that
GitHub sign-in, never with a token on the command line.

### The check script

`scripts/cutover-check-run.ts` runs the read-only checks this runbook lists,
so nobody copies them into the shell by hand. Run it from a checkout of `main`,
in the same shell, before step 0 and again after each step:

```bash
npm run cutover:check -- preflight --project "$PROJECT" --repo "$REPO" \
  --stratum-url "$STRATUM_URL" --token-file "$STRATUM_AUTH"
npm run cutover:check -- step-1 --project "$PROJECT" --repo "$REPO" \
  --stratum-url "$STRATUM_URL" --token-file "$STRATUM_AUTH"
```

For production add `--production`. For step 7 add `--change <change id>`.

- It applies the same guard as the block above. It refuses
  `@stratum/stratum` and `stratum-eng/stratum` without `--production`,
  `--production` with the staging URL, production's URL without it, any other
  instance, and the placeholder values. Names are compared ignoring case, as
  GitHub compares them, so `Stratum-Eng/Stratum` is production too.
- It reads the token from `--token-file` or the `STRATUM_TOKEN` environment
  variable, never from an argument, and refuses a token file that other
  accounts can read. `$STRATUM_AUTH` works as it is. It never prints the token.
- It only reads. Stratum gets `GET` requests. GitHub is read with `gh api`
  under your own `gh` sign-in, always on github.com: it sets `GH_HOST` to
  `github.com` for `gh`, so a shell set up for GitHub Enterprise reads the
  right host.
- It prints one line per check: `pass`, `fail`, `warn`, `to do` or `by hand`,
  what it checked, and the section of this runbook it comes from. It exits 1
  if any check fails, and 2 if it refuses the arguments. A `warn` alone exits 0.
- `preflight` also reads every workflow in `.github/workflows/` that runs on
  `pull_request` or `pull_request_target`. Each secret one of them reads, other
  than `GITHUB_TOKEN`, must sit under an `if` that keeps it off drafts or off
  pull requests: one that tests `github.event_name` or the pull request's
  `draft`. A `github.ref == 'refs/heads/...'` test alone does not count: under
  `pull_request_target`, `github.ref` is the base branch, so a draft against
  `main` passes it. It lists each use with its whole `if` for you to confirm,
  and fails any with none. It also fails unless the latest **CI - Main Branch** run on
  `main` finished `success`. A run still going is not a pass. With
  `--production` it also fails unless the cutover log in your checkout has a
  dry run row whose result starts with `Pass`.
- In a dry run, `preflight` compares the scratch project's whole
  `github_checks` entry with your checkout's: `checks`, `workflows` and
  `deadlineMs` (the same value, or absent from both), and
  `merge.requiredChecks`. It also reads production's latest **CI - Main
  Branch** run on `main` in `stratum-eng/stratum`, with `gh` only, and prints
  it on a line of its own with its two deploy jobs, since that is the run the
  deploy box counts. That line is `pass` or `by hand`, never `fail`: production's
  CI doesn't block the dry run, and the production `preflight` fails on it.
- `preflight` reads three boxes it once left to you (SI-445):
  - **Second maintainer.** It reads the project's
    [approvers](../api/endpoints/projects.md#who-could-approve-a-change),
    which only the project's admins can read: the people with write access or more, and whether each
    meets the organization's sign-in rules for the change page today. It passes
    when someone other than the token's own user, a person and not an agent,
    can sign in there: with a passkey or the organization's single sign-on
    where it requires a second factor, through its identity provider where it
    requires single sign-on. It names them by username. Otherwise it fails and
    says what is missing: no one else with write access, or who lacks a
    passkey. The organization's IP allowlist depends on where the approver
    signs in from, so the line only reminds you of it.
  - **Restore drill** (SI-165). It reads `GET /api/admin/restore/drill`
    (instance admins only) and passes on a drill with status `passed` in the
    last 14 days, with its date; otherwise it fails with the last pass's date
    or `none`. The weekly drill runs on staging only, so production keeps no
    passes: there the line is `by hand` and points to the dry run's line,
    which reads staging's. Whether `@stratum/stratum` is in production's
    `BACKUP_PINNED_PROJECTS` stays by hand.
  - **Break-glass rehearsal** (SI-164). It reads your checkout's
    `docs/runbooks/break-glass-self-hosting.md` and passes when its rehearsal
    log has a row and its "not yet rehearsed" status line is gone.

  In a dry run the restore drill and break-glass boxes are production's, so
  those two lines are `pass` or `by hand`, never `fail`, like the deploy box.
- Steps 1 and 4 read which rulesets put the `update` rule on `main` (GitHub
  names each rule's `ruleset_id`). If one other than Protect Main carries it,
  its bypass list is checked the same way as Protect Main's: empty and
  `"never"` at step 1, only the App at step 4.
- Step 4 also checks the force-push layout (SI-400): a ruleset named
  **Block force pushes on main**, active on `main`, holding
  `non_fast_forward` with an empty bypass list, and no `non_fast_forward`
  rule left in Protect Main. Force pushes blocked only inside Protect Main
  fail, because the App's bypass covers them there.
- Step 7 with `--change` also checks that the `stratum/checks/<change id>`
  branch is gone: GitHub answers 404 for it while it can read `main`. A
  branch still there fails.
- `preflight --window <start>/<hours>` lists the scheduled jobs that fire
  inside the planned window (SI-447). `<start>` is an ISO time with its zone
  (`2027-01-05T15:00:00Z`, `2027-01-05T09:00-06:00`) or `now`; without
  `--window` it is `now/4`. It reads every `schedule:` cron in this checkout's
  `.github/workflows/`, the Worker's cron triggers for the target's
  environment in `wrangler.toml` (`[env.production.triggers]` or
  `[env.staging.triggers]`), and Dependabot's schedule in
  `.github/dependabot.yml`. For each job that fires in the window it prints
  the first time in UTC and in your own time zone, how many times it fires,
  what it can do (merge, push, release, file issues, or nothing that touches
  `main`, from a table in the script) and its off switch: `RELEASE_AUTOPILOT`,
  `WORKSHOP`, or the mirror's **Import dependency updates automatically**
  setting. A job that can merge, push or release with its switch on, or not
  readable, is `warn`; so is a scheduled workflow the table doesn't know
  (`unknown effect`): add it to the table once you know what it does. The
  Monday run of Release Autopilot, which cuts the weekly release, gets a line
  of its own. A `warn` doesn't fail the check: it is for you to weigh before
  step 0. In a dry run, Release Autopilot's jobs skip outside
  `stratum-eng/stratum` and staging starts no Workshop, so those lines pass.
- `preflight` checks the token you run it with (SI-448), from
  `GET /api/users/me`, which reports the calling credential's kind, scope and
  expiry, never the token itself, and the project's approvers route, which
  only its admins can read. **Operator token** passes when it is a person's
  API token (or legacy key), `read_write`, with admin on the project, and
  expires more than 24 hours after the window's end (`--window`, or four hours
  from now). Otherwise it fails and says which part is missing: an agent's
  credential or an OAuth grant, a read-only scope, no admin, or an expiry
  inside the window or within 24 hours of its end. **Release token lifetime**
  reads the owning organization's maximum token lifetime
  (from the organization's security settings, SI-403). None, or 30 days or more,
  passes. Under 30 days it warns with the date by which a `STRATUM_API_TOKEN`
  made on cutover day must be renewed: see [Releases](#releases). An instance
  that doesn't report these leaves both lines by hand.
- `rolled-back` checks that [Rolling back the whole cutover](#rolling-back-the-whole-cutover)
  is complete (SI-446). It reads step 1's `protect-main-before.json` and
  `repo-variables-before.txt` from the directory you started `npm run` in, or
  from `--saved-dir PATH`, and fails, saying where step 1 saves them, when
  either is missing. Each line passes or fails with what differs:
  - the push mirror is disabled, and GitHub's `main` holds every commit on
    Stratum's `main` (its `lastPushedSha` is Stratum's `main`, or GitHub has
    merged again since and Stratum synced it);
  - the project's merge freeze is off;
  - Protect Main matches `protect-main-before.json`: name, target,
    enforcement, conditions, rules and bypass list. A bypass list GitHub
    leaves out of its answer, or out of the saved file, is by hand;
  - **Block force pushes on main** is as step 4's rollback leaves it: in
    place, active on `main`, `non_fast_forward` only, no bypass;
  - the repository variables match `repo-variables-before.txt`, names and
    values, with `RELEASE_AUTOPILOT` and `WORKSHOP` on lines of their own. A
    file that isn't `gh variable list`'s tab-separated output fails, rather
    than reading as "not set";
  - **CI - Main Branch** and **Release Autopilot** are `active`;
  - the project's last sync answered `"hasUpdates": false`. One `true` for
    Stratum's own `main`, with `"commitsBehind": 1` (gap 16), is `to do`: sync
    again and run it again. Any other `true` fails;
  - no `external` change is left open.

What it does not check, and prints as `by hand`: the boxes only a person can
tick (the go-ahead, SI-170, the pinned backup project, SI-166, dependency
updates), the App id against the App's settings page, the
break-glass runbook's section for our mirror, `stratum policy check` (step 3), that
step 1 saved its two files (`rolled-back` reads them later), and anything that would write. Step 5's sync refusal
is a `POST`, so it stays by hand. If `gh` cannot see the App's installation on
the repository's owner, the App's permissions and events are by hand too. So
is a ruleset's bypass list when GitHub's answer leaves `bypass_actors` out,
which it does when your `gh` sign-in can't edit the ruleset, an `update` rule
whose ruleset GitHub doesn't name, and a ruleset `ref_name` pattern the script
can't read (a malformed range such as `[z-a]`), which leaves whether the
force-push ruleset applies to `main` to you. In a dry run, production's
**CI - Main Branch** run is by hand when `gh` can't read it or it didn't
deploy, and the deploy box itself stays by hand. Step 7's branch check is by
hand when GitHub answers anything but 200 or 404, or 404 while `main` can't be
read. Step 0 counts the file as gone only when `gh` can read the repository
itself, since GitHub
answers 404 for a private repository it can't read. The change that removes
`.stratum/ci.yaml` is found by `ci.yaml` in its title, so the script lists it
for you to confirm on its change page that it deletes the file and nothing else.

## Steps

### 0. Remove `.stratum/ci.yaml`, in the same sitting

The project's CI executor stays paused, so no step in `.stratum/ci.yaml` ever
gets a run. In forge mode the merge gate requires a run of every step the base
branch's file lists, `optional` ones too, dispatched under that file's current
digest, so with the file in place every merge in Stratum is blocked. Its
`deploy:` section would also start a Stratum deploy pipeline after every
merge, for which the executor has no deploy target, while `ci.yml` deploys the
same commit on GitHub. Deploys stay on GitHub, so the whole file goes, not
only `steps:`. A file with neither `steps:` nor `deploy:` is invalid and would
block every merge too, so delete it rather than empty it.

It has to merge on GitHub, in layer mode, before step 1 locks `main`. Once the
project is in forge mode the file on `main` would block the merge that removes
it. In layer mode it changes nothing: the executor is paused, so the file
produces no runs, and GitHub's ruleset gates merges.

1. The change should already be open and `accepted` (see
   [Before you start](#before-you-start)). If it is not, make it now:

   ```bash
   git clone --depth 1 "https://github.com/$REPO.git" retire-ci && cd retire-ci
   git rm .stratum/ci.yaml
   stratum workspace create "$PROJECT" --name retire-ci
   stratum commit --project "$PROJECT" --workspace retire-ci -m "Remove .stratum/ci.yaml for the forge mode cutover (SI-292)"
   stratum change create --project "$PROJECT" --workspace retire-ci --wait
   cd ..
   ```

2. Jordan promotes it from the change page, signed in (it edits `.stratum/`,
   so an agent's promote is refused). That opens its pull request on `$REPO`.
3. When the pull request's required checks pass, squash-merge it on GitHub:

   ```bash
   gh pr merge <number> -R "$REPO" --squash
   ```

**Check:** GitHub `main` no longer has the file. Step 2's sync brings the
removal to Stratum, and step 3 checks it there.

```bash
gh api -i "repos/$REPO/contents/.stratum/ci.yaml?ref=main" 2>/dev/null | head -1
```

`HTTP/2.0 404 Not Found` means the file is gone. `200` means it is still
there. Any other status (401, 403, 5xx) or no output says nothing about the
file: stop and find out why before going on.

**Rollback:** nothing to undo for the cutover. In layer mode the file's absence
changes nothing. Put it back only if the project's CI executor is turned on
again (its name leaves `CI_CHECKS_PAUSED_PROJECTS`), or if deploys move to
Stratum's pipeline. Then restore it from git history, as a change merged the
same way as the project merges at the time:

```bash
git show <commit before step 0's merge>:.stratum/ci.yaml > .stratum/ci.yaml
```

### 1. Freeze merges on GitHub and in Stratum

Stop every merge to GitHub `main`, by people and by automation, and every merge
into the project in Stratum.

1. Announce the freeze to everyone who merges, and to every agent operator.
2. Bring open pull requests to zero. Merge each one that is ready. Close the
   rest; closing a promoted pull request marks its Stratum change `rejected`,
   so its work comes back as a new change after the switch. List what is left:

   ```bash
   gh pr list -R "$REPO" --state open
   curl -s "$STRATUM_URL/api/projects/$PROJECT/changes?status=promoted" \
     -K "$STRATUM_AUTH" | jq '.changes | length'
   ```

3. Save the current ruleset and repository variables. The rollbacks restore
   from these files, and `npm run cutover:check -- rolled-back` compares GitHub
   with them, so keep them until the 30 days are over, in the directory you
   run this in:

   ```bash
   RULESET_ID=$(gh api "repos/$REPO/rulesets" --jq '.[] | select(.name == "Protect Main") | .id')
   gh api "repos/$REPO/rulesets/$RULESET_ID" > protect-main-before.json
   gh variable list -R "$REPO" > repo-variables-before.txt
   ```

4. Lock `main` for everyone. This adds the **Restrict updates** rule to the
   Protect Main ruleset and empties its bypass list, so not even a repository
   admin can merge:

   ```bash
   jq '{name, target, enforcement, conditions, bypass_actors: [],
        rules: (.rules + [{"type": "update", "parameters": {"update_allows_fetch_and_merge": false}}])}' \
     protect-main-before.json \
     | gh api -X PUT "repos/$REPO/rulesets/$RULESET_ID" --input -
   ```

5. Stop the automation that merges or releases on GitHub. `RELEASE_AUTOPILOT`
   stops Release Autopilot's scheduled runs, and `WORKSHOP` stops the Workshop,
   which Stratum dispatches every hour. Start neither by hand during the freeze:

   ```bash
   gh variable set RELEASE_AUTOPILOT --body off -R "$REPO"
   gh variable set WORKSHOP --body off -R "$REPO"
   ```

6. Freeze merges in Stratum. A merge in Stratum during the freeze would put
   Stratum ahead of GitHub. The project's
   [merge freeze](../api/endpoints/projects.md#merge-freeze) refuses every
   merge into it with `409 MERGE_FROZEN`, for people and agents, forced or
   not, until it is lifted. It needs a project admin's personal token, which
   `$STRATUM_AUTH` holds (an OAuth grant is refused):

   ```bash
   curl -s -X PUT "$STRATUM_URL/api/projects/$PROJECT/merge-freeze" \
     -K "$STRATUM_AUTH" \
     -H "Content-Type: application/json" \
     -d '{"frozen": true, "reason": "Forge mode cutover (SI-292)"}' \
     | jq '{frozen, settled, landedWhileFreezing, landedTruncated, message}'
   ```

   Or, in the project's **Settings**, under **Merge freeze**, choose
   **Freeze merges**.

**Check:**

```bash
gh api "repos/$REPO/rules/branches/main" --jq '[.[].type]'      # includes "update"
gh api "repos/$REPO/rulesets/$RULESET_ID" --jq '.bypass_actors, .current_user_can_bypass'
# [] and "never"
gh pr list -R "$REPO" --state open                               # none that should merge first
gh variable list -R "$REPO"                                      # RELEASE_AUTOPILOT and WORKSHOP are off
curl -s "$STRATUM_URL/api/projects/$PROJECT/merge-freeze" \
  -K "$STRATUM_AUTH" | jq '{frozen, frozenBy, frozenAt}'         # "frozen": true, by Jordan
```

A merge in Stratum now answers `409` with `"code": "MERGE_FROZEN"`.
The freeze answer itself waited for any merge that was already pushing when the
freeze went on (up to about 30 seconds) and says how that went:

- `"settled": true`: every such merge has finished and no more merges can
  land. One thing can still move `main`: the post-merge check of a merge that
  landed before the freeze does not wait for the freeze, so if it fails, its
  automatic revert pushes a revert commit. Read `main` once more after those
  checks finish.
  `landedWhileFreezing` lists the changes that merged while the freeze was
  being set. If it lists any, Stratum's `main` moved after the freeze began:
  look at those changes and decide what to do with them before step 2. It
  names at most 20; `"landedTruncated": true` means more merged, so read
  `main` for the rest.
- `"settled": false`: the freeze is on, but Stratum could not confirm that a
  merge in flight has finished. Read Stratum's `main` now, wait a minute, and
  read it again. No merge should have landed; the only new commit you might see
  is such an automatic revert.

The settings page shows the same outcome after **Freeze merges**. To read
Stratum's `main`:

```bash
curl -s "$STRATUM_URL/api/projects/$PROJECT/branches" \
  -K "$STRATUM_AUTH" \
  | jq -r '.branches[] | select(.name == "main") | .oid'
```

**Rollback:** put the saved ruleset back, and the two variables to the values
in `repo-variables-before.txt` (`gh variable delete NAME -R "$REPO"` for one
that was not set before). Then lift the freeze in Stratum, and announce that
merging is open again.

```bash
jq '{name, target, enforcement, conditions, rules, bypass_actors}' protect-main-before.json \
  | gh api -X PUT "repos/$REPO/rulesets/$RULESET_ID" --input -
curl -s -X PUT "$STRATUM_URL/api/projects/$PROJECT/merge-freeze" \
  -K "$STRATUM_AUTH" \
  -H "Content-Type: application/json" \
  -d '{"frozen": false}'
```

Check the rollback: the `merge-freeze` read above answers `"frozen": false`.

### 2. Final sync

Bring Stratum's copy of the project level with GitHub `main`.

```bash
curl -s -X POST "$STRATUM_URL/api/projects/$PROJECT/sync" \
  -K "$STRATUM_AUTH" \
  -H "Content-Type: application/json"
```

Keep the `Content-Type` header: without it the route takes the request for the
settings page's form and answers `302` with an empty body, so there is no
`hasUpdates` to read.

Or, over MCP, `stratum_sync_project`, then `stratum_get_sync_status`. A sync
already running answers `400` with "A sync is already in progress for this
project"; wait for it, then run this again. Repeat until the answer has
`"hasUpdates": false`.

**Check:** the sync succeeded and Stratum's `main` is GitHub's `main`:

```bash
curl -s "$STRATUM_URL/api/projects/$PROJECT/sync/status" \
  -K "$STRATUM_AUTH" \
  | jq '{lastSyncStatus, lastSyncedCommit, commitsBehind, hasUpdates}'
gh api "repos/$REPO/commits/main" --jq .sha
curl -s "$STRATUM_URL/api/projects/$PROJECT/branches" \
  -K "$STRATUM_AUTH" \
  | jq -r '.branches[] | select(.name == "main") | .oid'
```

`lastSyncStatus` is `success`, `commitsBehind` is `0`, and the three commits
are the same. Write the commit down: it is the last commit merged on GitHub.

**Rollback:** nothing to undo. A sync only brings in commits GitHub already has.

### 3. Switch merge authority to Stratum: check the merge settings

From step 5 on, `.stratum/policy.yaml` on Stratum's `main` decides who may
merge. It came over in step 2, so check it now. The `merge:` block should read:

| Key | Value | Effect |
|---|---|---|
| `requiredApprovals` | `1` | One human approval. Agent approvals and the author's own never count. |
| `requiredEvaluators` | `["secret_scan"]` | The secret scan must have passed. |
| `allowForce` | `false` | No force merge. |
| `requireFreshBase` | `true` | A change evaluated on an old base re-evaluates first (`409 STALE_BASE`). |
| `requiredChecks` | `["Lint", "Type Check", "Unit Tests", "Integration Tests"]` | The GitHub Actions jobs of `pr-checks.yml`, run on a draft pull request from `stratum/checks/<change id>` and read back through the App (SI-301). `Dependency audit` and `Secret scan` from `security.yml` are read back too and shown on the change, but are not required checks, as on GitHub today. Stratum's own `secret_scan` evaluator (`requiredEvaluators` above) still gates every merge. |

The `github_checks` entry under `evaluators:` must name those six jobs, from
`.github/workflows/pr-checks.yml` and `.github/workflows/security.yml` only.

Every step in `.stratum/ci.yaml` is also a required check without being listed,
so that file must be gone (step 0). The keys are described in
[The merge protections](../user-guide/getting-started.md#the-merge-protections).

```bash
curl -s "$STRATUM_URL/api/projects/$PROJECT/content?path=.stratum/policy.yaml" \
  -K "$STRATUM_AUTH" | jq -r .value | sed -n '/type: github_checks/,/^[a-z]/p;/^merge:/,$p'
curl -s -o /dev/null -w '%{http_code}\n' \
  "$STRATUM_URL/api/projects/$PROJECT/content?path=.stratum/ci.yaml" \
  -K "$STRATUM_AUTH"                       # 404: the file is gone
```

If any value is not what you want, stop here and roll back step 1. In layer
mode the policy file changes on GitHub, so the fix is a pull request merged
there before a new freeze.

**Check:** the block reads as in the table, and the file passes the merge gate's
own parser. From a clean checkout of `main` at the commit from step 2:

```bash
stratum policy check "$PROJECT"           # exits 0 and lists the evaluators
```

**Rollback:** nothing to undo. This step changes nothing.

### 4. Lock GitHub `main` to the mirror's App

Let only Stratum's GitHub App update `main`, and block force pushes for
everyone, the App included.

This runs before the mirror is turned on, not after as in SI-292's list. The
frozen ruleset from step 1 refuses every update to `main`, so the mirror's
pushes would fail until the App is allowed.

After this step `main` is protected by two rulesets, and only the first has a
bypass list:

| Ruleset | Rules | Bypass list |
|---|---|---|
| Protect Main | Restrict deletions, Restrict updates, Require a pull request, Require status checks | Stratum's App, **Always** |
| Block force pushes on main | Block force pushes, nothing else | Empty |

A bypass covers every rule in its ruleset. So the force-push block must not
sit in Protect Main: there the App's bypass would cover it, and so would the
maintainer's team that the
[break-glass runbook](../runbooks/break-glass-self-hosting.md) adds to Protect
Main during an incident. The mirror never force-pushes, so the separate
ruleset costs it nothing.

1. Find the App's id. The Protect Main ruleset already names it as the
   `integration_id` of the `stratum/evaluation` check, which Stratum's App
   posts. Confirm it against the App ID on the App's settings page:

   ```bash
   APP_ID=$(gh api "repos/$REPO/rulesets/$RULESET_ID" \
     --jq '.rules[] | select(.type == "required_status_checks") | .parameters.required_status_checks[] | select(.context == "stratum/evaluation") | .integration_id')
   echo "$APP_ID"
   ```

2. Block force pushes in a ruleset of its own, **Block force pushes on main**,
   with an empty bypass list. Create it if the repository doesn't have it yet
   (the dry run's setup script creates it on the scratch repository); if it is
   there, read it instead:

   ```bash
   FORCE_ID=$(gh api "repos/$REPO/rulesets" --jq '.[] | select(.name == "Block force pushes on main") | .id')
   if [ -z "$FORCE_ID" ]; then
     gh api -X POST "repos/$REPO/rulesets" --input - <<'EOF'
   {
     "name": "Block force pushes on main",
     "target": "branch",
     "enforcement": "active",
     "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
     "rules": [ { "type": "non_fast_forward" } ],
     "bypass_actors": []
   }
   EOF
     FORCE_ID=$(gh api "repos/$REPO/rulesets" --jq '.[] | select(.name == "Block force pushes on main") | .id')
   fi
   gh api "repos/$REPO/rulesets/$FORCE_ID" --jq '{enforcement, rules: [.rules[].type], bypass_actors}'
   # {"enforcement":"active","rules":["non_fast_forward"],"bypass_actors":[]}
   ```

   If an existing one answers anything else, fix it on its settings page to
   match the body above before going on.

3. Make the App the only bypass actor on Protect Main, with bypass mode
   **Always**, and take the force-push block out of Protect Main if it holds
   one, so the App's bypass covers no force push. This runs after item 2, so
   force pushes stay blocked throughout:

   ```bash
   gh api "repos/$REPO/rulesets/$RULESET_ID" > protect-main-frozen.json
   jq --argjson app "$APP_ID" '{name, target, enforcement, conditions,
        rules: [.rules[] | select(.type != "non_fast_forward")],
        bypass_actors: [{"actor_id": $app, "actor_type": "Integration", "bypass_mode": "always"}]}' \
     protect-main-frozen.json \
     | gh api -X PUT "repos/$REPO/rulesets/$RULESET_ID" --input -
   ```

4. Check that the break-glass runbook's section
   [Our mirror: stratum-eng/stratum](../runbooks/break-glass-self-hosting.md#our-mirror-stratum-engstratum)
   still matches what is on GitHub now: the two rulesets, their ids and the
   maintainer team. Its step 2 depends on it.

**Check:**

```bash
gh api "repos/$REPO/rules/branches/main" --jq '[.[].type] | sort'
# ["deletion","non_fast_forward","pull_request","required_status_checks","update"]
gh api "repos/$REPO/rulesets/$RULESET_ID" --jq '.bypass_actors, .current_user_can_bypass'
# only the App, and "never" for Jordan
gh api "repos/$REPO/rulesets/$RULESET_ID" --jq '[.rules[].type] | index("non_fast_forward")'
# null: Protect Main holds no force-push block
gh api "repos/$REPO/rules/branches/main" --jq '.[] | select(.type == "non_fast_forward") | .ruleset_id'
# the id of "Block force pushes on main" only
```

`npm run cutover:check -- step-4` checks the same, and fails with a pointer to
this step when force pushes are blocked only inside Protect Main, when Protect
Main still holds the block, or when **Block force pushes on main** is missing,
has a bypass actor, is not active or does not apply to `main`.

That the App can push is proven by the first mirror push of a merge, in step 7.

**Rollback:** put back the frozen ruleset, which leaves `main` locked for
everyone as in step 1. Leave **Block force pushes on main** in place: it only
stops force pushes, which nobody makes in layer mode either, and step 1's
rollback doesn't need it gone.

```bash
jq '{name, target, enforcement, conditions, rules, bypass_actors}' protect-main-frozen.json \
  | gh api -X PUT "repos/$REPO/rulesets/$RULESET_ID" --input -
```

### 5. Turn on the push mirror

Mirror the project to the repository it was imported from. This is what puts
the project in forge mode: from now on Stratum refuses to sync from GitHub or
promote changes to pull requests (`409 PUSH_MIRROR_ENABLED`), and an accepted
change reads **Ready to merge**. It also turns on
[pull requests on the mirror](../user-guide/mirror-pull-requests.md), with the
contributor agreement that `CLA.md` asks for.

In the project's **Settings**, under **GitHub mirror**, enter
`stratum-eng/stratum`, tick **Accept pull requests** and **Require a
contributor agreement**, and choose **Set up mirror**. Or:

```bash
curl -s -X PUT "$STRATUM_URL/api/projects/$PROJECT/mirror" \
  -K "$STRATUM_AUTH" \
  -H "Content-Type: application/json" \
  -d "{\"repo\": \"$REPO\", \"enabled\": true, \"acceptPullRequests\": true, \"requireContributorAgreement\": true}"
```

A refusal names what is missing (`not-installed`, `not-authorized`,
`no-permission`, `taken`): see [Configure the mirror](../api/endpoints/projects.md#configure-the-mirror).

**Check:** within a minute or two the mirror is `ok` at the commit from step 2,
and sync is refused:

```bash
curl -s "$STRATUM_URL/api/projects/$PROJECT/mirror" \
  -K "$STRATUM_AUTH" \
  | jq '.mirror | {enabled, state, pending, lastPushedSha, lastError, acceptPullRequests}'
curl -s -X POST "$STRATUM_URL/api/projects/$PROJECT/sync" \
  -K "$STRATUM_AUTH" \
  -H "Content-Type: application/json"
```

Expect `"state": "ok"`, `"pending": false`, `lastPushedSha` equal to the commit
from step 2, and `409 PUSH_MIRROR_ENABLED` from the sync. If the state is
`diverged`, GitHub moved after step 2: read `lastError`, and roll back.

**Rollback:** first make sure every Stratum merge has reached GitHub: the
mirror is `ok`, `pending` is `false`, and `lastPushedSha` equals the `main`
commit from `GET …/branches`. Then disable the mirror. Disabling keeps its
settings and status and puts the project back in layer mode, where it syncs
from GitHub again:

```bash
curl -s -X PUT "$STRATUM_URL/api/projects/$PROJECT/mirror" \
  -K "$STRATUM_AUTH" \
  -H "Content-Type: application/json" \
  -d "{\"repo\": \"$REPO\", \"enabled\": false}"
```

Check the rollback with step 2's commands: the sync answers again. Write
down Stratum's `main` commit (`GET …/branches`) first. After merges in Stratum
(step 7 on), the first sync can answer `"hasUpdates": true` once, with
`"commitsBehind": 1` and `latestCommit` equal to Stratum's `main`: the mirror's
pushes do not move the commit the project last synced, so GitHub's head looks
new. That is expected, and the sync it queues brings in nothing. Repeat until
it answers `"hasUpdates": false`, and check that Stratum's `main` is still the
commit you wrote down. Reject any `external` change the mirror brought in
(`GET …/changes?status=external`); its pull request stays open on GitHub.

**If the mirror is not `ok`, don't disable it yet.** While it is `failed`,
`retrying`, `diverged` or `pending`, Stratum's `main` may hold merges GitHub
doesn't have, and layer mode would leave them stranded: the next sync reads
GitHub, which never had them. Keep the merge freeze, then:

1. Write down Stratum's `main` commit (`GET …/branches`) and `lastPushedSha`.
   The merges between them are the ones GitHub is missing.
2. Read `lastError` and fix its cause, as
   [Failures](../user-guide/push-mirror.md#failures) says: usually the App's
   permission or step 4's bypass.
3. Queue the push again, then wait for `ok` with `pending: false` and
   `lastPushedSha` equal to Stratum's `main`:

   ```bash
   curl -s -X POST "$STRATUM_URL/api/projects/$PROJECT/mirror/resume" -K "$STRATUM_AUTH"
   ```

4. Only then disable the mirror, as above.

If the state is `diverged`, something reached GitHub's `main` despite step 4's
lock. Don't force either side, and don't run the break-glass resync from
GitHub: it replaces Stratum's `main` with GitHub's and would drop the merges
from item 1. Stay in forge mode with merges frozen, follow
[Divergence](../user-guide/push-mirror.md#divergence) to bring the two
branches back to one line, and roll back once the mirror is `ok`. A mirror that
can't be brought back to `ok` means the rollback stops here: Stratum stays the
place merges happen, still frozen, until it can.

### 6. Keep deploys and releases on GitHub Actions

#### Deploys

Deploys stay where they are, at no added cost. Nothing changes on GitHub for
them; this part only checks that nothing will get in their way.

The mirror pushes each Stratum merge to GitHub `main` with a `git push` over
HTTPS, authenticated with the Stratum GitHub App's installation token
(`src/github/remote.ts`, `openGitHubRemote` and `pushRefFastForward`). GitHub
starts `push` workflows for a push made with an App installation token; only a
push made with a workflow's own `GITHUB_TOKEN` starts none. So each mirror push
starts:

- **CI - Main Branch** (`ci.yml`, `on: push` to `main`): tests, then deploys
  staging and production. Its deploy guard (`scripts/deploy-guard.mjs`) only
  compares the run's commit with `main`'s head, so a push that did not come
  from a merged pull request deploys like any other. Production deploys the
  same way as today, with whatever its GitHub `production` environment asks
  for. The build stamps `GITHUB_SHA` as its commit
  (`scripts/write-build-commit.mjs`), so `GET /api/health/simple`,
  `npm run is-live` and the deploy-lag alert keep working.
- **Docs Site** (`docs.yml`) for changes under `docs/` or `website/`.
- **Release** (`release.yml`) when `package.json` changes. See Releases below.
- **CodeQL** (`codeql.yml`), which gates nothing, as today.

The mirror pushes the branch as it is when it runs, so two merges in quick
succession can arrive as one push and one deploy of the later commit.

Leave **Deploy Production** (`deploy-production.yml`) and **D1 Migrate**
(`d1-migrate.yml`) as they are: both run only by hand (`workflow_dispatch`),
read GitHub `main`, which now follows every Stratum merge, and the break-glass
runbook refers to the first.

#### Releases

Release Autopilot keeps cutting releases, in Stratum (SI-316). It prepares the
release on GitHub Actions as before and hands it to
`scripts/release-stratum.ts`, which commits it to a Stratum workspace, opens a
change and waits for it to be `accepted`. Then:

- In forge mode Stratum refuses every promotion (`409 PUSH_MIRROR_ENABLED`),
  so the script merges the change in Stratum instead. It reads the project's
  mirror first; if the token may not read it (that takes a project admin), it
  asks for the promotion, and that refusal is the answer. It then asks
  `POST /api/changes/:id/merge` until the merge goes through, waiting up to 70
  minutes while the merge is refused only because required checks are queued,
  running or not yet reported: the checks from GitHub Actions arrive minutes
  after the change is accepted.
- The merge lands on Stratum's `main`, the mirror pushes it to GitHub `main`,
  and because it changes `package.json` that push starts **Release**
  (`release.yml`), which tags and publishes, and **CI - Main Branch**, which
  deploys.
- A failed check, a failed gate or a stuck check stops the run without a merge,
  and the failed run opens or updates the `release-blocked` issue, as before.
- `merge.requiredApprovals: 1` applies to release changes too, and the author's
  own approval does not count, so with the release token as the author every
  release waits for a person. Once the checks pass, the run stops with an error
  that names the change and its page: a maintainer other than the token's user
  approves the change there and merges it. The run's failure opens the
  `release-blocked` issue, which is the notice; it closes when that release
  publishes.
- A held release (`Breaking` or `Removed` entries) is not merged: the run
  leaves the change `accepted` and says so. A maintainer reads its
  `CHANGELOG.md` section, approves it and merges it.
- Merging takes a person's token. If `STRATUM_API_TOKEN` is an agent credential,
  or has no write access to the project, the merge is refused and the run stops
  saying so. Nothing widens merge rights for releases.
- An organization's maximum token lifetime (SI-403) applies to
  `STRATUM_API_TOKEN` too. If it is under 30 days, a token made on cutover day
  expires inside the 30 days after step 7: the preflight warns with the date
  to renew it by. Make the new token before that date, set it as the
  repository secret, and record the next date in SI-167's tracking, as
  [After the switch](#after-the-switch) says.
- If `main` moves after the change is evaluated, the merge is refused as stale,
  the script rejects the change and deletes its workspace, and the next run cuts
  the release again.

Leave the release workflows as they are: nothing on GitHub changes for this
step. Release Autopilot's scheduled runs stay off (`RELEASE_AUTOPILOT` from step
1) until step 7 turns them back on.

**Check:**

```bash
gh workflow list -R "$REPO" --all --json name,state \
  --jq '.[] | select(.name == "CI - Main Branch" or .name == "Release Autopilot" or .name == "Release") | "\(.name): \(.state)"'
# CI - Main Branch: active
# Release Autopilot: active
# Release: active
```

The deploys themselves are checked in step 7. The first release after the
switch is the release check: its Autopilot run ends at the approval error with
the change's page, a maintainer approves and merges it there, and **Release**
runs on the mirror's push and publishes the tag and the GitHub release.

**Rollback:** nothing to undo. In layer mode the script promotes the release
change to a pull request, as before the switch.

### 7. Merge the first change through Stratum

This proves steps 3 to 6 end to end. Use a small change, such as the row for
today in the [cutover log](#cutover-log).

1. Make it in a workspace and open it as a change. `stratum commit` sends the
   files staged in a local checkout of `main`, so edit and stage the log first:

   ```bash
   git clone --depth 1 "https://github.com/$REPO.git" cutover && cd cutover
   # Add today's row to the "Cutover log" table in this file, then:
   "${EDITOR:-vi}" docs/developer/forge-mode-cutover.md
   git add docs/developer/forge-mode-cutover.md
   stratum workspace create "$PROJECT" --name cutover-log
   stratum commit --project "$PROJECT" --workspace cutover-log -m "Record the forge mode cutover"
   stratum change create --project "$PROJECT" --workspace cutover-log --wait
   ```

2. Once accepted, it reads **Ready to merge**, not Ready to promote. While
   merges are still frozen from step 1, the page says so in place of the
   **Merge** button, and `stratum change merge <id>` is refused with
   `MERGE_FROZEN`. Lift the freeze now:

   ```bash
   curl -s -X PUT "$STRATUM_URL/api/projects/$PROJECT/merge-freeze" \
     -K "$STRATUM_AUTH" \
     -H "Content-Type: application/json" \
     -d '{"frozen": false}'
   ```

   **Merge** is then the page's main button.
3. Its GitHub checks run (SI-301): a draft pull request from
   `stratum/checks/<change id>` opens on `$REPO`, and the change page shows
   `Lint`, `Type Check`, `Unit Tests` and `Integration Tests` going from queued
   to passed as the jobs finish. Until they pass, a merge is refused naming the
   check. The same from the API:
   `curl -s "$STRATUM_URL/api/changes/<id>/checks" -K "$STRATUM_AUTH" | jq '.checks[] | {name, status}'`.
   `stratum change merge <id>` before any approval is refused with "Requires 1
   approval, has 0".
4. The second maintainer approves it on its change page, signed in to Stratum
   in the browser: an approval needs a browser session, so an API token, and
   the CLI with it, is refused with `403 SESSION_REQUIRED`. Then it merges
   (**Merge** on the page, or `stratum change merge <id>`).
5. Announce that merging is open, in Stratum only.
6. Turn Release Autopilot's scheduled runs back on, now that merges are open
   (step 1 turned them off; the Workshop stays off, see gap 8):

   ```bash
   gh variable set RELEASE_AUTOPILOT --body on -R "$REPO"
   ```

**Check:**

```bash
# The mirror pushed the merge commit, through the ruleset from step 4.
curl -s "$STRATUM_URL/api/projects/$PROJECT/mirror" \
  -K "$STRATUM_AUTH" | jq '.mirror | {state, pending, lastPushedSha}'
gh api "repos/$REPO/commits/main" --jq .sha
# The mirror push started CI - Main Branch, which deployed staging and production.
gh run list -R "$REPO" --workflow ci.yml --event push --limit 3 \
  --json headSha,status,conclusion,url
# Production runs the merged commit.
curl -s "$STRATUM_URL/api/health/simple" | jq -r .deployed.commit
# Stratum started no deploy of its own (step 0 removed the pipeline).
curl -s "$STRATUM_URL/api/projects/$PROJECT/deployments?limit=5" \
  -K "$STRATUM_AUTH" | jq '.deployments[] | {name, status}'
# Within five minutes of the merge, this change's checks pull request is closed
# and its branch deleted. Use the change id that `stratum change create` printed.
CHANGE_ID=chg_...
gh pr list -R "$REPO" --state open --limit 200 --json number,headRefName \
  --jq ".[] | select(.headRefName == \"stratum/checks/$CHANGE_ID\")"
```

The mirror is `ok` with `lastPushedSha` equal to GitHub's `main`. The newest
**CI - Main Branch** run is for that commit, started by `push`, and finished
`success` with its staging and production deploy jobs run, not skipped. Production
reports that commit, Stratum lists no new deployment, and the last command
prints nothing: this change's checks pull request is closed. `gh variable list -R "$REPO"`
shows `RELEASE_AUTOPILOT` as `on`. In the dry run, `ci.yml`'s deploy jobs skip (they run only in
`stratum-eng/stratum`) and staging reports its own commit, so there the check
is that the run started at all, for the mirrored commit, and its **Test** job
passed.

**Rollback:** a bad change is undone by a revert, which is a new change. A
failed deploy is re-run from its GitHub Actions run, and a bad production
deploy is rolled back as before the cutover, with `wrangler rollback`
([Deployment: Rollback Strategy](deployment.md#rollback-strategy)). If the
mirror push failed, or the push started no **CI - Main Branch** run, roll back
the whole cutover.

## Rolling back the whole cutover

1. Freeze again: announce it, and freeze merges in Stratum as in step 1,
   item 6. Check that it answers `"frozen": true`:

   ```bash
   curl -s -X PUT "$STRATUM_URL/api/projects/$PROJECT/merge-freeze" \
     -K "$STRATUM_AUTH" \
     -H "Content-Type: application/json" \
     -d '{"frozen": true, "reason": "Rolling back the forge mode cutover"}' | jq .frozen
   ```

2. Undo step 6, then step 5, then step 4, each with its **Rollback**. Steps 3
   and 2 have nothing to undo.
3. Undo step 1 last. That reopens merging on GitHub and lifts the freeze in
   Stratum. Leave step 0 as it is: without `.stratum/ci.yaml` layer mode works
   as before.

The order matters. Step 5's rollback runs while `main` is still locked to the
App, so GitHub cannot move between the mirror's last push and the project's
return to layer mode. Every merge made in Stratum stays, because step 5's
rollback disables the mirror only once it has pushed them all to GitHub, and
the sync after it brings in nothing new (after merges in Stratum it can answer
`"hasUpdates": true` once first, as step 5's rollback says). If the mirror can't get there, the rollback
stops at step 5, as its rollback says.

4. Check that the rollback is complete, from the directory that holds step 1's
   `protect-main-before.json` and `repo-variables-before.txt` (or pass
   `--saved-dir` with that directory). For production add `--production`:

   ```bash
   npm run cutover:check -- rolled-back --project "$PROJECT" --repo "$REPO" \
     --stratum-url "$STRATUM_URL" --token-file "$STRATUM_AUTH"
   ```

   Every line must pass. A half-done rollback (the mirror off but `main` still
   locked to the App, the freeze left on, a variable not put back) leaves
   GitHub unable to merge while Stratum doesn't merge either, and this is
   where it shows. See [The check script](#the-check-script) for what each
   line reads.

## Dry run on staging

Run this whole runbook, end to end, against staging first, including every
rollback, then the steps again.

### Prepare it in one command

From a checkout of `main`, in the shell from [Set up the shell](#set-up-the-shell)
with your staging token in `$STRATUM_AUTH`, and with `gh` signed in as someone
who can create repositories under the scratch repository's owner, run
`scripts/cutover-dry-run-prepare-run.ts`. Put your scratch repository, staging
project and the staging App's id (from the App's settings page) in place of
the placeholders:

```bash
npm run cutover:dry-run-prepare -- --scratch-repo owner/scratch-repository \
  --project @staging-namespace/scratch-project --staging-app-id <staging App id> --plan
npm run cutover:dry-run-prepare -- --scratch-repo owner/scratch-repository \
  --project @staging-namespace/scratch-project --staging-app-id <staging App id> \
  --token-file "$STRATUM_AUTH"
```

- With your own `gh` sign-in it creates the scratch repository, private, under
  the owner you give, if it does not exist, and pushes a copy of production's
  `main` to it (`git` signs in through `gh auth git-credential`; pushing the
  workflow files needs the `workflow` scope, `gh auth refresh -s workflow`).
  Production is only read. A repository that exists must be private, and its
  `main` must be production's `main` or an ancestor of it, which it
  fast-forwards (never forced), or the setup's policy commit on top of one
  from an earlier run. Anything else stops it before any push.
- It checks that the staging App is installed on the repository with the
  permissions and events in [Before you start](#before-you-start), with
  `cutover:check`'s own preflight check. If it is not, it prints the step
  (install the staging App on that repository from the App's settings page)
  and waits for Enter, then checks again; `q` stops.
- It runs `cutover:dry-run-setup`'s `--apply` path, described below,
  in-process: the policy entries and the two rulesets.
- It sends the staging import with your token, and waits for it, printing its
  status, 10 seconds apart for at most 15 minutes. A failed or cancelled
  import stops it.
- Then it writes the two names to `ops/cutover-staging.local.json`. Git
  ignores that file. `cutover:dry-run` and `cutover:dry-run-setup` read it in
  place of `ops/cutover-staging.json` when it exists, under the same rules:
  names only, and a token-like key, the placeholders and production's names
  are refused. It ends with the one-line change to `ops/cutover-staging.json`
  for whoever records the names afterwards ([gap 13](#gaps-found-while-writing-this)).
- `--plan` prints every call and GitHub action it would make, and makes none.
  Before any call it refuses `stratum-eng/stratum`, production's URL and
  project, and the placeholders. Production's App id is recorded only in
  production's Protect Main, so a staging App id that is production's is
  refused right after that one read, before anything else. The token is read
  as `cutover:check` reads it and is never printed.

The manual steps below are what it does, and stay the reference.

### The manual steps

Start with `scripts/cutover-dry-run-setup-run.ts`, from a checkout of `main`,
once the scratch repository holds a copy of `main` and the staging App is
installed on it. Put your scratch repository, staging project and the
staging App's id (from the App's settings page) in place of the placeholders:

```bash
npm run cutover:dry-run-setup -- --scratch-repo owner/scratch-repository \
  --staging-app-id <staging App id> --project @staging-namespace/scratch-project
npm run cutover:dry-run-setup -- --scratch-repo owner/scratch-repository \
  --staging-app-id <staging App id> --project @staging-namespace/scratch-project --apply
```

- The first command prints the plan and writes nothing: the Protect Main
  ruleset it would create, the **Block force pushes on main** ruleset, the
  policy entries it would commit, and the staging import request, each in
  full.
- The ruleset is production's Protect Main, read with `gh`, with the staging
  App's id as the `integration_id` of `stratum/evaluation`. Production's
  ruleset id, source, links and bypass list are left out, and so is any rule
  that names another of production's ids (a repository or a team); the plan
  lists what it left out.
- The policy entries are this checkout's `github_checks` entry and
  `merge.requiredChecks`. The rest of the scratch repository's
  `.stratum/policy.yaml` stays as it is.
- With `--apply` it commits the entries to a new branch,
  `cutover-dry-run-policy`, fast-forwards the scratch repository's `main` to
  that commit, then creates Protect Main and **Block force pushes on main**
  (non-fast-forward pushes only, empty bypass list, as step 4 leaves
  production), in that order because Protect Main stops direct updates to
  `main`. Step 4 then finds the force-push ruleset in place. It uses your own `gh` sign-in on github.com.
  Then it prints the import command; run that in the shell from
  [Set up the shell](#set-up-the-shell), with your staging token in
  `$STRATUM_AUTH`.
- Run it again and it finds the rulesets and the entries in place and writes
  nothing. A **Block force pushes on main** ruleset already there must match
  the planned one the same way, or it stops. A Protect Main ruleset already there counts as in place only when
  it matches the planned one: target, enforcement, the branches it applies
  to, an empty bypass list, and every rule with its parameters, including each
  required status check and its App. If it differs in any of these, or the
  branch is there without the entries, it stops, lists what differs, and
  prints no import command; it never changes or deletes either. Fix the
  ruleset on its settings page to match the printed payload, or delete it and
  run the command again.
- It refuses `stratum-eng/stratum` as the scratch repository, production's URL,
  production's project, the placeholder values, and a staging App id that is
  production's App id. It never reads or prints a token, and production is only
  read.
- Without `--scratch-repo` it takes the scratch repository, and the project
  unless `--project` is given, from `ops/cutover-staging.local.json` when it
  exists, otherwise from `ops/cutover-staging.json`, under the dry run's rules.

Use:

- `STRATUM_URL=https://staging.app.usestratum.dev`, and a token for staging.
- A scratch GitHub repository, never `stratum-eng/stratum`, holding a copy of
  `main`, with the staging GitHub App installed on it. Import it into staging as
  the project, so the final sync and the switch are both exercised. Before you
  start, give it a Protect Main ruleset like production's, with the staging
  App's id as the `integration_id` of `stratum/evaluation`, so that step 4 finds
  the staging App and not the production one.
- The staging GitHub App with the permissions and events from
  [Before you start](#before-you-start) on the scratch repository, and the
  scratch project's `.stratum/policy.yaml` with the same `github_checks` entry
  and `merge.requiredChecks` as production's. Then step 7 sends a real change
  through a draft checks pull request, which is the end-to-end test that list
  asks for.

In the scratch repository, the deploy jobs in `ci.yml` skip, because they run
only in `stratum-eng/stratum`. The run still starts on the mirror's push, which
is what step 7 checks there: that a push by the staging App starts `push`
workflows. Step 6's workflow commands are still worth running there.

Run `npm run cutover:check` with the staging values before step 0 and after
each step, as in [The check script](#the-check-script). In a dry run its
`preflight` also prints the `github_checks` entry and `merge.requiredChecks`
the scratch project's `.stratum/policy.yaml` needs, taken from this checkout's
own policy file, and fails if the project's file differs. It ends with the two
`cutover:dry-run-setup` commands for that scratch repository and project;
`--apply` puts those entries in place before you import it.

### One command per step

Once the scratch project is imported, `scripts/cutover-dry-run-run.ts` sends
each step's Stratum calls for you, so nobody copies the `curl` calls above one
by one. It reads the staging project and the scratch repository from
`ops/cutover-staging.local.json`, which `cutover:dry-run-prepare` writes,
when it exists, and otherwise from `ops/cutover-staging.json`: names only,
never a token. The committed file holds the runbook's placeholders until
someone records the real names there. Then, from a checkout of `main`, in the
shell from [Set up the shell](#set-up-the-shell):

```bash
npm run cutover:dry-run -- 1 --plan
npm run cutover:dry-run -- 1 --token-file "$STRATUM_AUTH"
npm run cutover:dry-run -- 2 --token-file "$STRATUM_AUTH"
```

The steps are `1` to `7`, `rollback-5` and `rollback-7`. Steps 0 and the
preflight have none: run their checks with `npm run cutover:check`.

- Steps 1, 2, 3, 5 and 7 send that step's Stratum calls, written out above,
  with the same bodies and the JSON content type. Step 2 repeats the sync, 10
  seconds apart, until `"hasUpdates": false`, and fails after 12 tries. Step 5
  waits for the mirror to be `ok` and not `pending`, then sends the sync that
  must answer `409 PUSH_MIRROR_ENABLED`. Step 7 waits the same way for the
  mirror's push of the merge.
- The GitHub items (step 1's items 1 to 5, steps 4 and 6, and the rollbacks'
  rulesets and variables) and the browser ones (step 7's approval and merge)
  are printed with this runbook's commands, for you to run in this shell. The
  step waits for Enter; `q` stops it. At step 7, item 1, paste the change id
  that `stratum change create` printed, or pass `--change <change id>`, so the
  step 7 check finds its checks pull request.
- `rollback-5` and `rollback-7` run
  [Rolling back the whole cutover](#rolling-back-the-whole-cutover) from the
  state after step 5 and after step 7. They freeze again, then check that the
  mirror is `ok`, not `pending`, and at Stratum's `main`; if it is not, they
  stop before disabling it, as step 5's rollback says. Then they disable the
  mirror, sync until `"hasUpdates": false`, check that Stratum's `main` did not
  move, and list any `external` change to reject. After step 7 one `true`
  answer for Stratum's own `main` is expected (gap 16); after step 5 a `true`
  answer fails. Step 4's and step 1's GitHub rollbacks wait for Enter, and the
  freeze is lifted last.
- After the calls it runs that step's `cutover:check`, in-process (the
  rollbacks run `rolled-back`, reading step 1's saved files from the directory
  you ran the driver in), and prints `pass` or `fail` for the step. A step
  that fails or stops exits 1.
- `--plan` prints every call the step would make, with its URL and body, and
  the GitHub items, and makes none. It needs no token.
- It is for staging only. Before any call, `--plan` included, it refuses
  production's URL, `@stratum/stratum` and `stratum-eng/stratum` in any case,
  the placeholders, and any URL but `https://staging.app.usestratum.dev`. It
  takes no `--production`, `--project`, `--repo` or `--stratum-url`. The token
  is read as `cutover:check` reads it, from `--token-file` or `STRATUM_TOKEN`,
  and is never printed.
- Each step's result is kept in `cutover-dry-run-results.json` in the current
  directory, names and results only. Every run ends with the cutover log row:
  the date, `Dry run`, your `gh` login, the project and repository, `Pass`
  once every step has passed (`Fail` or `Incomplete` until then), and each
  step's result. `npm run cutover:dry-run -- log` prints it again.

The commands written out in each step stay the reference: the driver sends the
same calls, and the runbook command check keeps them right.

Record the result as a row in the cutover log, with the staging project and
the scratch repository you used: paste the row `npm run cutover:dry-run`
printed. Fix anything this runbook got wrong before the cutover.

## Cutover log

| Date | Run | Operator | Staging project and scratch repository | Result | Notes / issue |
| --- | --- | --- | --- | --- | --- |

## Gaps found while writing this

0. **Checks after the switch: done (SI-301).** With the project's CI executor
   paused, nothing produced the check runs the merge gate required, so every
   merge would have been blocked. Merges now gate on `pr-checks.yml`'s jobs on
   GitHub Actions through the `github_checks` policy entry. A change that edits
   `.github/` is sent to GitHub only by a person (re-run one of its checks from
   the change page) and needs an approval to merge. Our project's entry
   merged as PR #911 on Dec 17, 2026. `.stratum/ci.yaml` comes out in step 0, because its listed steps
   would block every merge while the executor is paused.

1. **Releases in forge mode: done (SI-316).** Release Autopilot promoted a
   change to cut a release, which forge mode refuses with
   `409 PUSH_MIRROR_ENABLED`. It now merges the release change in Stratum once
   its required checks pass, and the mirror's push of that merge starts
   `release.yml`. Each release still waits for a maintainer's approval, which
   the policy requires and the release token cannot give itself: see
   [Releases](#releases). Tags stay a GitHub matter: `release.yml` tags the
   commit on GitHub, and a project's remote does not accept tag pushes, so
   release tags stay on the mirror only (SI-166).
2. **Security scanning stays on GitHub Actions.** The dependency audit and the
   gitleaks scan keep running in `security.yml` on each change's draft checks
   pull request, and reach the change page through `github_checks`. Neither is
   required to merge, as on GitHub today. The Stratum CI steps written for them
   (SI-291) leave with `.stratum/ci.yaml` in step 0 and come back from git
   history if the executor is turned on. CodeQL stays on GitHub, where it runs
   on each mirror push and gates nothing. See
   [Security checks in Stratum CI](stratum-ci-security.md).
3. **Freeze switch in Stratum: done (SI-293).** Step 1 and the whole-cutover
   rollback freeze merges with the project's merge freeze, and step 7 lifts it,
   instead of relying on a rule people follow.
4. **Deploys from Stratum: not needed while deploys run on GitHub.** The
   executor has no deploy target for this project (`ci-executor/wrangler.toml`
   has no `DEPLOY_TARGETS`). SI-295 is closed for now; reopen it if deploys
   move to Stratum's pipeline.
5. **A Stratum deploy does not record its commit.** Matters only for deploys
   from Stratum's pipeline. While `ci.yml` deploys, the build stamps
   `GITHUB_SHA`. SI-294 is closed for now, with 6 below; reopen it with SI-295.
6. **The deploy-lag alert waits for a GitHub run.** Not a problem while
   `ci.yml` deploys: the mirror's push starts that run.
7. **"Deployed to production" notes for Stratum merges: done (SI-296).**
   `ci.yml` still runs `scripts/deployed-pr-comments.mjs` after each production
   deploy, but it comments only on merged pull requests, and a Stratum merge
   has none, so it posts nothing and fails nothing. The production Worker now
   notes the deploy on each merged change's page itself, on its five-minute
   cron, because `DEPLOY_LAG_PROJECT` is set
   ([Deployment](deployment.md)).
8. **The Workshop merges on GitHub (SI-297).** Its merge pass promotes accepted
   changes and squash-merges their pull requests, which forge mode refuses. A
   forge-mode merge pass is built in the Workshop's own repository
   (`stratum-eng/workshop`) and waits to be merged there; this repository then
   calls it at a pinned commit. Until then the Workshop stays off (`WORKSHOP`
   not `on`).
9. **The docs site deploys from GitHub: decided, it stays there (SI-298).**
   `docs.yml` deploys it on pushes to `main`, which the mirror's pushes are.
10. **Previews off; Claude Code review not part of the forge flow: decided
    (SI-298).** Previews were turned off in SI-170 (PR #904), with no separate
    previews account, decided by Jordan on Dec 16. Claude Code review
    (`claude-review.yml`) is not disabled: it still runs on any pull request
    marked ready. It skips drafts, and the checks pull requests stay drafts, so
    it does not run in the forge flow, and it is not moved into Stratum:
    Stratum's own AI review runs on every change and is the review of record.
    Nobody should mark a checks pull request ready. The workflow file stays
    until a cleanup change removes it, which needs a person's promote.
11. **Some dependency updates still need a person.** With the mirror's
    `autoImportDependencyUpdates` setting on (SI-120), Dependabot's verified
    updates to manifests and lockfiles are imported without a maintainer.
    GitHub Actions updates, updates with any other file, and updates with a
    commit that is not the bot's own verified commit stay `external` for a
    maintainer to import. Every update, imported either way, still needs
    whatever approvals the policy asks for.
12. **The branch lock is checked by reading rules, not by a push.** Step 4 can
    only show the ruleset; the App's first real push happens in step 7. The
    App's id is read from the existing ruleset because the repository records it
    nowhere else.
13. **The staging project and scratch repository are named in
    `ops/cutover-staging.json` (SI-437), or in `ops/cutover-staging.local.json`
    (SI-444).** The dry run needs both. `npm run cutover:dry-run-prepare`
    writes the local file, which git ignores and the dry run reads in place of
    the committed one, so a dry run needs no change of its own first. It
    prints the one-line change to `ops/cutover-staging.json`: whoever records
    the names afterwards makes it in a change of its own, in place of the
    placeholders, and records them in the cutover log's column for them
    (SI-318).
14. **Step 2's sync sent no `Content-Type`: fixed (SI-408).** The route took
    it for the settings page's form and answered `302` with an empty body, so
    "repeat until `hasUpdates: false`" could not be read. Every sync `curl`
    here now sends `Content-Type: application/json`. Found by the cutover
    rehearsal test (SI-408).
15. **Step 7 approved from the CLI: fixed (SI-408).** `stratum change review`
    runs on an API token, and approvals need a browser session
    (`403 SESSION_REQUIRED`). The second maintainer now approves on the change
    page. Found by the cutover rehearsal test (SI-408).
16. **The rollback after step 7 expected `hasUpdates: false` at once: fixed
    (SI-408).** The mirror's pushes do not move the project's last-synced
    commit, so the first sync after Stratum merges answers `hasUpdates: true`
    once with GitHub's head equal to Stratum's `main`, and the next answers
    `false`. Step 5's rollback now says so. Found by the cutover rehearsal test
    (SI-408).
17. **The check script expected Release Autopilot disabled at step 6: fixed
    (SI-408).** Its `step-6` check wanted `disabled_manually`; the runbook
    keeps the workflow `active` with its scheduled runs off through
    `RELEASE_AUTOPILOT` (SI-316). It now expects `active` and checks that
    `RELEASE_AUTOPILOT` is `off`. Found by the cutover rehearsal test
    (SI-408).

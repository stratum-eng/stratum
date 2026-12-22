# Changes API

A change is a reviewable, evaluation-gated proposal to move a project's default
branch. See the [OpenAPI specification](../openapi.yml) for exact schemas, and
[Reviews and Comments](reviews.md) for the discussion layer on top of a change.

## List Changes
`GET /api/projects/{namespace}/{slug}/changes`

The project goes in two path segments, as in every other project route:
`/api/projects/@acme/api/changes`. The older one-segment form,
`/api/projects/{name}/changes`, still works with the project encoded as
`@acme%2Fapi`, for listing and creating. Before it was fixed, a GET in that
form was answered by the project route and failed with
`Project '@acme/api/changes' not found`. Creating in the one-segment form also
accepts a legacy bare project name. Listing does not: a bare name there, as in
`/api/projects/@acme/changes`, is read as the project route
`/api/projects/{namespace}/{slug}` for a project whose slug is `changes`. It
answers with that project if one exists and you can read it, and `404`
otherwise; either way it is not a list of changes. List with the two-segment
form.

`?status=` filters by status. `external` lists the pull requests from the
project's GitHub mirror that are waiting for a maintainer to
[import](#import-a-pull-request) them.

## Create Change
`POST /api/projects/{namespace}/{slug}/changes`

```json
{
  "workspace": "fix-retries",
  "title": "Retry on 5xx only",
  "description": "A 4xx is the caller's mistake and retrying it trips the circuit breaker.\n\nFixes #214."
}
```

Only `workspace` is required. `title` is one line of up to 200 characters, and
`description` is up to 20,000 characters of markdown. Give both: the title heads
the change page and the changes list, and both carry over to the pull request
when the change is promoted to GitHub. A change that has no title at the moment
is headed by the subject of its first commit.

Evaluation runs **off the request** where the instance has an evaluation queue
(the hosted instance does): the response is `202` with the change in status
`evaluating` and no verdict. Poll `GET /api/changes/{id}` until the status leaves
`evaluating` — it becomes `accepted` or `needs_changes`, with the evaluation runs
recorded exactly as an inline evaluation records them. A change cannot be merged
while it is `evaluating`, even with `force`.

Each evaluator runs under its own deadline, so one that hangs fails closed in
place (score 0, a reason naming the deadline) without holding up the others. A
run that cannot finish at all — retries exhausted, or a consumer that never
reported back, which the five-minute sweep detects — leaves the change
`needs_changes` with `evalReason` starting `Evaluation did not complete`.
Re-evaluate to try again.

On an instance with no evaluation queue bound, or when enqueueing fails,
evaluation runs inline and the response is `201` with the verdict, as it always
was. A workspace containing git submodules is refused with the explanatory
message — inline as a `400`, queued as a `needs_changes` verdict.

## Get Change
`GET /api/changes/{id}`

Anyone who can read the project can read a change. What it cost and who was
told about it are for the people who can write to the project: for anyone
else `costs` is empty, the evaluation runs leave out `llmTokens`,
`llmTokensEstimated`, `usdMicros` and `llmModel`, `promotionWaiting` leaves out
`userId` (here and in `GET /api/projects/{namespace}/{slug}/changes`), and an
`externalPullRequest`'s `closure.error` is `null`. When an evaluator could not
run at all (it could not be built, its provider errored, a project secret it
needs is missing), its `reason`, and the change's `evalReason`, say so without
the detail, which is shown to writers. A verdict's reason, what a review found
or which rule failed, is the same for everyone.

For a change that came from a pull request on the project's GitHub mirror, the
response also carries `externalPullRequest`:

```json
{
  "repo": "acme/widgets",
  "number": 7,
  "url": "https://github.com/acme/widgets/pull/7",
  "author": "casey-c",
  "title": "Fix the widget",
  "headSha": "9f2c1e7a…",
  "importedHeadSha": null,
  "commits": 2,
  "changedFiles": 3,
  "state": "open",
  "refusal": null,
  "importedBy": null,
  "importedAt": null,
  "agreementConfirmedBy": null,
  "agreementConfirmedAt": null,
  "commitAuthors": [],
  "closure": { "state": "none", "error": null }
}
```

`title`, `author` and `commitAuthors` are text chosen by the pull request's
author. Display them as text.

## Changes that edit the same files
`GET /api/changes/{id}/overlaps`

The other open changes in the same project whose last evaluated diff touches
some of the same files as this one, so their authors can agree which goes
first before both merge. Needs read access to the project; anyone else gets
`404`, as for a change that does not exist.

```json
{
  "changeId": "chg_8f2b…",
  "overlaps": [
    {
      "changeId": "chg_31c0…",
      "title": "Rework sessions",
      "workspace": "sessions",
      "status": "accepted",
      "paths": ["src/auth.ts"],
      "sharedPathCount": 1
    }
  ]
}
```

Each change's files are recorded when an evaluation's verdict lands, so a
change appears here once it has been evaluated. On an instance with no
evaluation queue, a re-evaluation does not record them yet: there the list
reflects the change's first evaluation. Open means not merged,
rejected or reverted, and for a promoted change, a pull request that is not
merged or closed. `overlaps` is empty for a change that is not open itself. At
most 20 changes are listed, oldest first, each with at most 10 shared paths;
`sharedPathCount` counts them all. Only the first 1,000 paths of a change's
diff, in sorted order, are recorded, so on a larger diff an overlap in a later
path is not seen and `sharedPathCount` counts only the recorded paths. A change
page shows the same list, and the Changes list names them on each row.

## Review feedback on the pull request
`GET /api/changes/{id}/pr-feedback`

The reviews, line review comments and conversation comments on the GitHub pull
request the change was promoted to, read with the instance's GitHub App, so an
agent with no GitHub credential of its own can answer the review. Each item has
`newSincePromotion`, true when it came after the change was last promoted, and
bots are included with `author.bot` true. The bodies are other people's and
bots' words. Needs read access to the project; agent tokens may call it. A
change that was never promoted gets `404 NOT_PROMOTED`, and a project whose
repository the App cannot read gets `409 GITHUB_NOT_CONNECTED`. See the
[OpenAPI specification](../openapi.yml) for the full shape.

## Import a pull request
`POST /api/changes/{id}/import`

Brings the commits of an `external` change's pull request into a workspace and
starts the change's evaluation. See
[Pull requests on the mirror](../../user-guide/mirror-pull-requests.md) for the
whole flow and its trust model.

A person with write access to the project only. An agent gets `401`.

```json
{ "agreementConfirmed": true, "headSha": "9f2c1e7a…" }
```

Both fields are optional. `agreementConfirmed` is required when the mirror sets
`requireContributorAgreement`. `headSha` is the head commit you looked at; send
it so that commits pushed since are not imported unseen.

Answers `202` with the change, its `externalPullRequest`, and
`evaluation.mode` (`queued`, or `inline` when the verdict is already in the
response).

| Status | `code` | Meaning |
|---|---|---|
| `409` | `NOT_EXTERNAL` | The change is not waiting to be imported |
| `409` | `PR_HEAD_MOVED` | The pull request has commits newer than `headSha` |
| `409` | `PR_NOT_OPEN` | The pull request is closed, or no longer targets the default branch |
| `409` | `EXTERNAL_IMPORT_UNAVAILABLE` | The mirror is disabled or no longer accepts pull requests |
| `422` | `CONTRIBUTOR_AGREEMENT_REQUIRED` | `agreementConfirmed` was not `true` |
| `502` | `GITHUB_ACCESS_DENIED` | GitHub refused the App's token for the mirror repository. Always `502`, whatever status GitHub gave |
| `422` | `PR_TOO_MANY_COMMITS`, `PR_TOO_MANY_FILES`, `PR_TOO_LARGE` | Over a [limit](../../user-guide/mirror-pull-requests.md#limits) |
| `422` | `SUBMODULES_UNSUPPORTED`, `LFS_UNSUPPORTED` | The pull request adds a submodule or a Git LFS pointer |
| `422` | `PR_CONFLICTS`, `PR_UNRELATED_HISTORY`, `PR_EMPTY` | It cannot be joined to the default branch, or adds nothing to it |

A `422` other than the first is also stored on the change, as
`externalPullRequest.refusal`, until the pull request gets new commits.

## Update Change
`PATCH /api/changes/{id}`

Sets or clears the `title` and `description`. Send either or both; `null` or an
empty string clears a field, and a field left out is not touched. Needs write
access to the project. Agent tokens are accepted: the text is the author's
account of the change and no gate reads it. Returns `{ "change": … }`.

## Re-evaluate
`POST /api/changes/{id}/evaluate`

Users only. Merged, rejected and reverted changes cannot be re-evaluated. An
`external` change answers `409 EXTERNAL_NOT_IMPORTED`:
[importing](#import-a-pull-request) it is what starts its evaluation.

With an evaluation queue this **re-enqueues** and answers `202`: the change
moves to `evaluating` under a new run, and any run still in flight is
superseded — its verdict is discarded when it finishes, so an older run can
never overwrite a newer revision's result. Re-evaluating a change that is stuck
in `evaluating` is allowed, and is the manual way to recover it. Without the
queue the evaluation runs inline and answers `200` with the verdict.

A **promoted** change can be re-evaluated: this is how follow-up commits to its
pull request pass the gates. Push them to the change's workspace and evaluate it.
The change moves to `accepted` or `needs_changes` like any other; an accepted one
is [promoted](#promote-to-a-github-pr) again, which pushes the new
revision to the same pull request. Until then the pull request keeps the revision
it had. The new verdict is posted to it as a comment, but no commit status is set
on its head, which is a different revision; promoting posts the status for the
revision it publishes.

When the workspace hasn't moved since the change's last finished AI review, the
base it was diffed against is the same, and the policy, model, title and
description are unchanged, that review is **reused**: recorded again for this
run with no model call, its reason ending "Reused from the last AI review: same
commit, base, policy, model, title and description." Add `?rereview=true` to review again
anyway. See
[Re-running at the same commit](../../user-guide/code-review.md#re-running-at-the-same-commit-reuses-the-review).

When the change already has a finished AI review, the `llm` evaluator reviews
only the commits since that review and re-checks its open findings; every other
evaluator reads the whole change. The whole change is reviewed again after a
rebase or a merge from the default branch, on a re-run with no new commits
whose policy or model changed or that asked for `rereview=true`, and in the
other cases listed under
[Follow-up pushes](../../user-guide/code-review.md#follow-up-pushes-are-reviewed-as-their-new-commits).
The `llm` run's `review` (`scope`, `toSha`, `fromSha`, `findings`, `blocking`)
says what was read.

An inline evaluation records its results, its verdict and any approval
dismissal together, or not at all. None of them is recorded, the change keeps
its status, and the answer is `409 CHANGE_FINALIZED` with the change's `status`
when, while it ran, the change was:

- merged, rejected or reverted;
- promoted, when it had not been promoted before the evaluation began;
- promoted again, when it had been: any promotion recorded while the evaluation
  ran counts, including one that pushed the same revision again, and whatever
  the change's status is by the time the evaluation finishes.

An evaluation of a promoted change that no promotion overtook replaces
`promoted` with its verdict, as described above.

Of two evaluations of the same change that overlap, the one that **started
later** decides, even when both judged the same revision. Two runs started in
the same millisecond are ordered by run id. An inline evaluation is refused with
`409 EVALUATION_SUPERSEDED`, with the change's `status`, when by the time it
finishes the change carries a run that started after it:

- a later inline evaluation that has already recorded its verdict. An inline
  evaluation is recorded only when it finishes, so an earlier one that finishes
  first is recorded, and may be posted to the pull request before the later one
  finishes. The later one's verdict then replaces it, there and on the pull
  request;
- a queued evaluation, or a stuck-evaluation sweep re-dispatching a change still
  `evaluating`. Those name their run as soon as they start, so `status` can
  still be `evaluating`.

Nothing of a refused evaluation is recorded or posted to the pull request, and
it dispatches no checks. An evaluation that is recorded dispatches its checks
only while the change still names it, so one superseded in the meantime does
not end the checks of the run that replaced it.
The evaluation's cost is still recorded, since it was spent. A change deleted
while it ran answers `404`.

Re-evaluation runs under the **current** evaluator defaults, so a change that
passed under older limits may fail. Approvals are dismissed when the evaluated
base moves, not only when the tip does.

## Reject
`POST /api/changes/{id}/reject`

Users only. Merged changes cannot be rejected.

## Merge
`POST /api/changes/{id}/merge`

Runs the full merge gate. Common refusals (see [Error codes](../errors.md) for
the full list and the response shapes):

| Code | Meaning |
|---|---|
| `MERGE_FROZEN` | A project admin has [frozen merges](projects.md#merge-freeze) on the project; refused even with `force`. The body carries `reason`, `frozenBy` and `frozenAt` |
| `MERGE_FREEZE_UNVERIFIABLE` (`503`) | Whether merges are frozen could not be read, or the merge could not register itself for a freeze to wait on. Nothing merged; retry |
| `EVALUATION_PENDING` | The change is still `evaluating`; refused even with `force` |
| `EXTERNAL_NOT_IMPORTED` | The change is `external`: a pull request nobody has imported; refused even with `force` |
| `PR_HEAD_MOVED` | The change came from a pull request that now has commits newer than the ones imported; refused even with `force` — import them first |
| `EVALUATION_MISSING` | The evaluation failed closed and pinned no revision; refused even with `force` — re-evaluate first |
| `400` | The change is `reverted`; refused even with `force` — open a new change to land it again |
| `STALE_BASE` | Under `merge.requireFreshBase`: the recorded base is behind project HEAD, or the change has no recorded base |
| `BASE_UNVERIFIABLE` (`503`) | Under `merge.requireFreshBase`: project HEAD could not be read, so freshness could not be verified. Nothing merged; retry |
| `STALE_WORKSPACE` | The workspace advanced after evaluation |
| `WORKSPACE_UNVERIFIABLE` | Workspace state could not be verified against what was evaluated |
| `PROTECTION_BLOCKED` | Blocked by branch protection; the response lists `reasons`. A [required check](#check-runs) that is missing, `queued`, `running`, `failed` or `errored` for the evaluated revision appears here |
| `MERGE_CONFLICT` | Conflicts; the response carries a conflict id |

## Merge a Batch
`POST /api/projects/{name}/changes/merge-batch`

Resolves and policy-gates every change, then merges the eligible ones onto the
project head with a **single push** (see
[ADR 004](../../adr/004-high-frequency-agent-commits.md)). At most 80 changes per
request, and requires the RepoDO backend. `force` is deny-by-default and must be
allowed by project policy (`merge.allowForce: true`).

The `200` response has three lists, and a client must read all of them:
`merged` holds the ids that merged, `conflicted` the ids that hit a merge
conflict, and `skipped` each change that was not attempted, with a `reason`.

When nothing is eligible the answer is `400`, and its body carries the
`skipped` list. One case is different: under
`merge.requireFreshBase`, if the project head could not be read and that
leaves nothing to merge, the answer is `503 BASE_UNVERIFIABLE` with the
`skipped` list. That is a fault to retry, not an ineligible batch.

A change that came from a pull request on the mirror is skipped, so that its
commits are kept. Merge it on its own.

Under `force`, a change that edits the merge-protection config is skipped: it
needs a human approval, which force does not give, the same rule as for a
single merge. Merge it on its own once it is approved.

While a project admin has [frozen merges](projects.md#merge-freeze), the whole
batch is refused with `409 MERGE_FROZEN`, with or without `force`, and nothing
is merged.

## Check runs

Per-job CI results a project's runner reports back to a change, asynchronously.
The policy block, the runner contract and the gate are described in
[Check runs](../../user-guide/checks.md); this is the HTTP surface.

A check run:

```json
{
  "id": "chk_51c0…",
  "changeId": "chg_8f2b…",
  "revision": "4a7d…",
  "baseSha": "9c1e…",
  "name": "test",
  "attempt": 1,
  "status": "running",
  "summary": "142 of 214 tests",
  "detailsUrl": "https://ci.example.com/runs/8841",
  "createdAt": "2026-11-09T12:00:00.000Z",
  "startedAt": "2026-11-09T12:00:04.000Z",
  "deadlineAt": "2026-11-09T12:30:00.000Z"
}
```

`status` is `queued`, `running`, `passed`, `failed` or `errored`. `revision` is
the evaluated head sha the run was dispatched for. `attempt` counts runs of the
same check on the same revision; `completedAt` is present once the status is
terminal.

### List a change's check runs
`GET /api/changes/{id}/checks`

Needs read access to the project. Returns the **newest run of each check on
the change's evaluated revision** — the set `merge.requiredChecks` is checked
against:

```json
{ "changeId": "chg_8f2b…", "revision": "4a7d…", "checks": [ … ] }
```

`revision` is `null`, and `checks` empty, for a change that has not been
evaluated yet. `?all=true` returns every run instead: all revisions and all
attempts, oldest first.

### Re-run a check
`POST /api/changes/{id}/checks/{checkId}/rerun`

Users only, with write access to the project. Creates a new run of the same
check **on the same revision** and dispatches it to the runner; the run named
in the URL stops counting. Answers `202` with `{ "check": { … } }` — the new
run, `queued`.

| Status | Code | Meaning |
|---|---|---|
| `404` | `NOT_FOUND` | No such check run on this change |
| `409` | `EVALUATION_PENDING` | The change is still `evaluating`; its checks are dispatched when that finishes |
| `409` | `STALE_REVISION` | The workspace has new commits, or the change is on another revision. Re-evaluate the change instead |
| `409` | `CHECK_SUPERSEDED` | A newer run of this check exists; re-run that one |
| `409` | `CHECK_NOT_DECLARED` | The policy on the default branch no longer declares this check |
| `409` | `CI_PAUSED` | First-party CI is switched off for this project on this instance (`CI_CHECKS_PAUSED_PROJECTS`), so a CI step is not re-run |
| `409` | `POLICY_INVALID` | The project's policy file is invalid |
| `409` | `CONFLICT` | The change is merged, rejected or reverted |
| `502` | `CHECK_DISPATCH_FAILED` | The new run was created but the runner could not be reached. The body carries it as `check`, already `errored` |

A [first-party CI](../../user-guide/ci.md) step is re-run as a whole job: every
step in it gets a new run, and the response carries the one for the check named
in the URL.

A [check from GitHub Actions](../../user-guide/checks.md#checks-from-github-actions-forge-mode)
is re-run by sending the evaluated revision to GitHub again: every check of the
`github_checks` entry gets a new run, filled from GitHub's newest results. For
a change that edits `.github/`, only a person signed in to Stratum (not a
scoped API token or an OAuth connection) sends it; otherwise the new runs are
`errored` with a summary that says so, and the answer is `502
CHECK_DISPATCH_FAILED`. Such a check has no callback: `POST /api/checks/{id}`
answers `401` for it whatever signs the report.

### Read a CI step's log
`GET /api/changes/{id}/checks/{checkId}/log`

The output of one [first-party CI](../../user-guide/ci.md) step, as
`text/plain`. Needs read access to the project. This is the URL such a check's
`detailsUrl` holds. A running step's log grows between requests.

| Status | Code | Meaning |
|---|---|---|
| `404` | `NOT_FOUND` | No such change, or no such check run on it |
| `404` | `CHECK_HAS_NO_LOG` | The check was reported by a project's own runner; follow its `detailsUrl` instead |
| `404` | `CHECK_LOG_NOT_FOUND` | The executor has no log for this run: not started yet, or expired |
| `502` / `503` | `CI_EXECUTOR_UNAVAILABLE` | `502`: the executor could not be reached or refused the request. `503`: the instance has no executor, or it is misconfigured; the error message names the setting |

### Report a check run (runner callback)
`POST /api/checks/{checkRunId}`

Called by the **runner**, not by an API client. It takes no bearer token and no
session: the request is authenticated by `X-Stratum-Signature: sha256=<hex>`,
the HMAC-SHA256 of the raw body under the project secret the policy's `checks`
entry names — or, for a [first-party CI](../../user-guide/ci.md) step, under the
instance's executor secret, which only the instance's own executor holds. A token bound to one project or organization is refused before
routing.

```json
{
  "checkRunId": "chk_51c0…",
  "headSha": "4a7d…",
  "status": "passed",
  "sequence": 3,
  "summary": "214 tests passed",
  "detailsUrl": "https://ci.example.com/runs/8841"
}
```

`checkRunId` must equal the id in the URL and `headSha` the run's revision.
`status` is `running`, `passed`, `failed` or `errored`. `sequence` is a
positive integer that increases with every report for the run. `summary`
(truncated to 4,000 characters) and `detailsUrl` (an `http(s)` URL without
credentials, at most 2,048 characters) are optional. The body may be at most
64 KB.

| Status | Code | Meaning |
|---|---|---|
| `200` | — | `{ "applied": true, "check": { … } }` — recorded |
| `200` | — | `{ "applied": false, "check": { … } }` — a redelivered or out-of-order report (`sequence` not above the last applied one); nothing changed |
| `400` | `INVALID_REPORT` | Signed, but not a valid report |
| `401` | `INVALID_SIGNATURE` | Missing or wrong signature, **or no such check run** — the same response either way, so the endpoint does not reveal which ids exist |
| `409` | `STALE_REVISION` | `headSha` is not the run's revision, or the change has moved to a newer revision |
| `409` | `CHECK_SUPERSEDED` | A newer run of this check replaced this one |
| `409` | `CHECK_TERMINAL` | The run already finished; terminal states are final |
| `409` | `CHECK_DEADLINE_EXCEEDED` | The deadline passed first; the run is `errored` |
| `413` | `PAYLOAD_TOO_LARGE` | Body over 64 KB |

Every `409` carries the run's current state as `check`. Unauthenticated
requests share the per-address anonymous rate limit.

## Promote to a GitHub PR
`POST /api/changes/{id}/github-pr`

Users and agents, with write access to the project. An agent may promote because
a change can only be promoted once its gates have passed, and whether the pull
request merges is still decided on GitHub; `promotedBy` records the agent's id.
An agent can only open a **draft**: any `draft` other than `true` is refused with
`403 PROMOTION_NEEDS_PERSON` from an agent token, a scoped API token or an OAuth
grant, because asking for review is a person's decision (see
[Mark the PR ready for review](#mark-the-pr-ready-for-review)). For the same
reason, when one of those credentials promotes a change whose pull request is
already open and ready, for example after a review asked for changes, the pull
request is first **returned to draft**, and then the new commits are pushed: new
code does not reach a pull request marked ready until a person marks it ready
again. The change records the pull request as a draft, so its page offers
**Mark ready for review** again. If GitHub refuses that, the answer is `502 GITHUB_ERROR` and nothing is
pushed.

A project can make that decision ahead of time. With

```yaml
promotion:
  openAs: ready_when_gates_pass
```

in the policy on its default branch, a change whose gates passed on the revision
being pushed opens **ready for review** for any credential, an agent's included,
and promoting it again keeps the pull request ready, or marks it ready if it was
a draft. `"draft": true` still opens a draft, and so does a change whose gates
did not all pass or that has no evaluated revision on record. The setting is read
from the default branch, never from the change, so a change cannot turn it on for
itself, and `.stratum/policy.yaml` is protected config that only a person can
promote. Leaving it out, or `openAs: draft`, keeps the behaviour above. The
answer's `github.readyForReview` says whether the pull request is ready; with the
setting on, a draft also carries `github.draftReason`.

Two kinds of change have to be promoted by a person. For them, three kinds of
credential get `403 PROMOTION_NEEDS_PERSON`: an agent token, a scoped API
token, and an OAuth grant (an MCP client, the CLI) acting for a user, since
those are the credentials an agent is handed. A signed-in browser session
counts as the person, and so does the legacy account-wide `stratum_user_` key,
which is not scoped and predates delegation. All of this is about credentials
with write scope: a read-only API token or an `mcp:read` grant never gets this
far, and is refused with `403 TOKEN_SCOPE_INSUFFICIENT` like any other write.

- **A workspace whose `.github/` differs from the project's.** A pull request
  from a branch of the repository itself runs that branch's workflow files with
  the repository's secrets, so a changed workflow would run as written the
  moment the pull request opened. The whole directory is compared as git
  objects against the project's current default branch, so nothing beneath it
  can differ unnoticed. A workspace that is behind the project can differ
  through no change of its own; bring it up to date with
  `POST /api/workspaces/{namespace}/{slug}/workspaces/{name}/update` (MCP:
  `stratum_update_workspace`), which evaluates it again. The
  same comparison is then made against the base branch **on GitHub**, because
  the project is a copy of the repository as of its last sync and the pull
  request runs on the repository as it is now: a project that has fallen
  behind is refused until it is synced and the workspace brought up to date.

  This rule covers the workflow files, not the code they run. A workflow that
  builds or tests a pull request runs the change's own code, with whatever
  secrets that workflow is given. Stratum's gates have passed on that code, but
  nobody has approved it. If agents promote on your project, keep secrets out
  of the workflows that run on pull requests from `stratum/**` branches, or
  put those jobs behind a GitHub environment that needs approval.
- **A change to the merge-protection config** (`.stratum/policy.yaml`,
  `stratum.config.json`), which needs a human approval to merge.

When the refusal is because the change itself edits `.github/` (the workspace
is not behind the project, and the project has not moved since the change was
evaluated) or the merge-protection config, the change records that it is
waiting on a person, and Stratum emails the person the credential acts for (an
agent's owner, for an agent token) with a link to the change page: once per
evaluated revision, however often the agent (or anyone else) retries, and once
more if it is still accepted and unpromoted a day later. A notice that could
not be sent is retried every quarter of an hour until it goes out. The change page and
the Changes list show it. Promoting clears it. Re-evaluating the same revision
changes nothing; a refusal at a different evaluated revision starts a new
notice, to whoever asked that time. The other refusals (a workspace or project
behind, a check that could not run) send nothing, since a person is not what
they wait on. Sending needs the `EMAIL` binding and `EMAIL_FROM_ADDRESS`;
without them the state is still recorded and shown, and the notice goes out
once they are set.

The change page, the Changes list and the person's **Awaiting you** page
(`/awaiting`, or [`GET /api/me/awaiting`](#changes-waiting-on-you)) show such a
change while it is accepted, across all their projects.

If those comparisons cannot be made for a reason that may pass, the answer is
`503 PROMOTION_CHECK_UNAVAILABLE` with a `Retry-After`: the project and
workspace could not be read even after a couple of retries within the request,
or GitHub could not be reached or answered with a server error (also retried,
unless GitHub named a wait), or GitHub is rate-limiting (not retried).
`Retry-After` is 30 seconds, or GitHub's own wait when it named a longer one
(its `Retry-After`, or a rate limit's reset time; a minute for a rate limit that
names none), never more than an hour. That is not an answer about the change, so promoting again later
may still be refused. Nothing was pushed and nobody is emailed. If it keeps
happening, the instance's operator should look.

Other GitHub failures are refusals, not `503`s, because no retry fixes them:
when GitHub denies access to the repository (401, a 403 that is not a rate
limit, 404), or answers with a listing that cannot be read (too large to return
whole, or missing the tree or an entry's id), the answer is
`403 PROMOTION_NEEDS_PERSON`. The `403` also comes back if
the change has no evaluated revision on record. This guard covers workflow *files*
only: your existing workflows still run on a promoted pull request, with
whatever secrets they expose to pull requests, and they run the code the agent
wrote. Scope those secrets with that in mind.

The change must be `accepted`, or `approved` with its gates passed (`evalPassed`),
or already promoted, and the project
must be connected to GitHub with a configured token. Creates a PR — **draft by
default** — from branch `stratum/{changeId}` and marks the change `promoted`.

```json
{ "title": "…", "body": "…", "draft": true }
```

The PR base is **always the project's own recorded default branch** and is not
accepted from the request body: this endpoint acts with an instance GitHub
credential, so honouring a caller-supplied base would let any caller aim it at
a branch of its choosing.

The credential is the GitHub App's installation token when the app is installed
on the repository **and** that installation is linked to the project's owner
(see [GitHub App installations](github-app.md)), or an operator binding names
the project's owner for the repository's GitHub owner. The instance-wide
`GITHUB_TOKEN` is used only for such a binding. A project with neither gets
`403`, and a project that is not the repository's canonical project gets
`409 GITHUB_REPO_NOT_CANONICAL`.

The three `403`s that setting up the GitHub App fixes say what is missing in
plain words, naming the repository and the project's owner, and carry the
setup page's path as `setupUrl`. The `code` is the same as before:

| `code` | When |
|---|---|
| `GITHUB_NOT_AUTHORIZED` | No App installation could be used (it is not installed on the repository, for example), and no operator binding names the project's owner |
| `GITHUB_APP_NOT_AUTHORIZED` | The App is installed, but the installation is not linked to the project's owner |
| `GITHUB_APP_PERMISSION_DENIED` | The App lacks a permission it needs on the repository; when known, the message names the permissions asked for, at least one of which isn't granted |

```json
{
  "error": "Stratum can't open a pull request on acme/widgets yet. Install the Stratum GitHub App on that repository and link it to @acme.",
  "code": "GITHUB_APP_NOT_AUTHORIZED",
  "setupUrl": "/github/app/setup"
}
```

`setupUrl` is a path on this instance. The change page links to it when
Promote is refused this way, and `stratum_promote_change` adds the full
address to its error text. When no App credential could be obtained and
`GITHUB_TOKEN` is unset, the answer is `400 GITHUB_NOT_CONFIGURED` rather than
a refusal. That covers an instance with no App configured, a configured App
that is not installed on the repository, and a configured App whose
installation lookup or token minting failed. The last case is logged as a
"GitHub App token unavailable" warning; check for it before assuming the
configuration is missing.

**Who the PR is opened as.** The branch is always pushed with the credential
above. The PR itself is opened as the person promoting, or as the owner of the
agent promoting, when that person has
[connected their GitHub account](github-app.md#connect-a-github-account), so
that GitHub records them as its author, and with the instance's own credential
otherwise (reported as `app`). The response
reports it under `github`:

| Field | Meaning |
|---|---|
| `pullRequestAuthor` | The author's GitHub login, as GitHub returned it. Absent when GitHub named none. |
| `openedAs` | `user` or `app`: who this call opened the PR as. `app` means the instance's own credential, which is the GitHub App's installation token or, under an operator binding, `GITHUB_TOKEN`. Absent when the PR already existed, since its author was settled when it was first opened. |
| `openedAsAppBecause` | Present with `openedAs: "app"` on an instance where accounts can be connected. `not_connected`: the promoter has no connection. `connection_expired`: their authorization lapsed or was revoked, and has been removed; they need to connect again. `refresh_in_progress`: another promotion of theirs was renewing the authorization at that moment. `unavailable`: the connection could not be read or renewed just now. `github_refused`: GitHub would not open the PR as them, for example because they cannot read the repository. |

The change records the same answer when a promotion opens its pull request,
as `githubPrOpenedAs`, `githubPrAuthor` and `githubPrOpenedAsAppBecause`, and
the change page shows it. A promotion that reuses an existing pull request
leaves what was recorded when it was opened, and a change promoted before this
was recorded has none of them.

None of these fails the promotion by itself: Stratum then creates the PR with
the instance credential, and that attempt succeeds or fails (`502
GITHUB_ERROR`) as it would have without a connection. A PR opened with the instance's credential can be closed and the
change promoted again once the cause is fixed.

If a re-evaluation begins while the branch is being pushed, the response is
`409 EVALUATION_PENDING`: the PR exists and its link is recorded (`github` in
the body), but the change is not marked `promoted`. Promote again once the
evaluation finishes; that re-pushes to the same PR.

When GitHub already has an open pull request on the change's branch (a retry
after a promotion whose answer was lost, or a pull request reopened on GitHub),
Stratum takes it as the change's pull request only if Stratum opened it: by the
instance's credential, by the person promoting, or as the change's own recorded
pull request. It must also come from the repository's own `stratum/{changeId}`
branch and target the default branch. Otherwise the answer is
`409 PR_BRANCH_IN_USE` with its number in `pullRequestNumbers`, and nothing is
recorded. GitHub allows one open pull request per branch and base, so close
that pull request and promote again.

### Changes waiting on you
`GET /api/me/awaiting`

Every accepted change, across the projects you can write to (your own and your
orgs'), that only a person can promote: it edits GitHub workflows or the
merge-protection config. Longest waiting first, at most 200 (`hasMore` is
`true` when there are more). The same rows as the **Awaiting you** page at
`/awaiting`, so an agent connected as you can tell you what is waiting.

A row is listed only if you could promote it yourself, signed in: you have
write access to the project after its org's second-factor and IP-allowlist
policies, and the project promotes to GitHub (it has a GitHub repository and
does not mirror to one). Changes waiting on your approval under
`merge.requiredApprovals` are not listed.

User credentials only: an agent token, or an OAuth grant bound to an agent,
gets `401`, as for `GET /api/me/org-invites`. An agent can't promote these
changes, and the list is about your access, not the agent's.

```json
{
  "changes": [
    {
      "id": "chg_…",
      "title": "Pin the deploy workflow's actions",
      "project": "@acme/api",
      "reason": "github_workflows",
      "reasonText": "Edits GitHub workflows",
      "waitingSince": "2026-12-16T09:12:00Z",
      "url": "https://app.usestratum.dev/changes/chg_…"
    }
  ],
  "count": 1,
  "hasMore": false
}
```

`reason` is `github_workflows` ("Edits GitHub workflows") or
`protected_config` ("Edits merge protection config"). Both come from the
change's evaluated revision: a change whose evaluated diff edits `.github/` or
the merge-protection config is listed from the moment it is accepted, with no
promotion attempted, as is one an agent was refused promoting at that revision.
A change evaluated before `.github/` edits were recorded is listed for one only
after such a refusal. `title` falls back to the workspace name when the change has none.
`waitingSince` is when an agent was first refused promoting this revision, or,
when none was, when the change was last evaluated.

### Mark the PR ready for review
`POST /api/changes/{id}/github-pr/ready`

Takes the change's pull request out of draft, so promoting a change and asking
for its review stay two separate decisions. A person only, with write access to
the project; no body. A scoped API token or an OAuth grant (one acting as an agent
included) is refused with `403 READY_NEEDS_PERSON`, and an agent token with
`401`: those act for a user
but are what an agent is handed, and on a repository whose workflows deploy or
test pull requests, marking one ready can be what lets its code run with
secrets. Use the change page, signed in, or GitHub. It acts on the pull request the change was promoted to.

When the person marking it ready has connected their GitHub account, the call is
made with their token, so GitHub shows them as the one who asked for review.
Otherwise, or when GitHub refuses their token, it is made with the instance
credential that pushes a promoted branch, under the same rules, and GitHub shows
the Stratum app. A token GitHub rejects as invalid (`401`) disconnects that
account, as promotion does. Their token is never what decides whether the action
succeeds. `markedAs` names the credential of the call that succeeded, `person` or
`app`. It is not a promise about who GitHub shows: a pull request that was
already ready gets no new event at all.

```json
{ "ready": true, "changeId": "chg_…", "alreadyReady": false, "markedAs": "person",
  "github": { "owner": "acme", "repo": "api", "prNumber": 42 } }
```

A pull request that is already ready succeeds with `alreadyReady: true`. A
change that was not promoted gets `409 NOT_PROMOTED`. A pull request that turns
out to be closed on GitHub gets `409 PULL_REQUEST_CLOSED`, and the change's
`githubPrState` is corrected to `closed`. If GitHub refuses, the answer is `502 GITHUB_ERROR` with
GitHub's message.

A change carries `githubPrDraft` once this is known. Marking the pull request
ready or converting it back to a draft on GitHub updates it too.

When the pull request is closed on GitHub, a promoted change follows it:
merged becomes `merged` (with GitHub's merge time as `mergedAt`), closed
without merging becomes `rejected`. A merged change is never moved back. If
GitHub's webhook does not arrive, Stratum also asks GitHub directly: for up to
50 promoted changes after each successful sync of the project, and in the
background when someone opens a promoted change's page (at most once a minute
per change, and not in the first two minutes after promotion), so the page
shows the result on its next view. Neither applies to a project that mirrors to
GitHub, which merges in Stratum.

A change follows only the pull request it was promoted to. Anyone who can read
the repository can open another pull request from the change's
`stratum/<change id>` branch, and Stratum ignores every event from it (opened,
new commits, closed, merged, ready, draft, reviews): it cannot re-point the
change's link, and closing it does not reject the change.

Once a change has a linked PR, each evaluation posts the verdict to the PR as a
comment (edited in place on re-evaluation), and as a `stratum/evaluation` commit
status when the revision it evaluated is the PR's head. A verdict on commits the
PR does not carry yet updates only the comment. Promotion posts the change's latest verdict the same way, on the
revision it pushed, since the change was evaluated before the PR existed. That
post is best-effort and not retried: if it fails, the promotion still succeeds,
and promoting again re-posts it.

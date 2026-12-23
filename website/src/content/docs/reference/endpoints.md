---
title: "API Endpoints"
description: "The Stratum REST API surface — projects, branches, workspaces, changes, reviews, issues, deployments, agents, users, organizations, and GitHub App installations."
editUrl: "https://github.com/stratum-eng/stratum/edit/main/docs/api/endpoints/README.md"
---

- [Projects](#projects-api) — projects, branches, browsing, import, sync
- [Workspaces](#workspaces-api)
- [Changes](#changes-api) — the change lifecycle, merging, GitHub promotion
- [Reviews and Comments](#reviews-and-comments-api) — comment threads and review verdicts
- [Issues](#issues-api) — the built-in issue tracker
- [Deployments and Deploy Secrets](#deployments-and-deploy-secrets-api) — post-merge deployments,
  the approval gate, and the per-project secret store
- [Agents](#agents-api)
- [Users](#users-api) — profile, account deletion, API tokens
- [Organizations](#organizations-api)
- [GitHub App installations](#github-app-installations) — which Stratum owner's projects may
  act on GitHub through an app installation

The complete, authoritative surface — request and response schemas included —
is the [OpenAPI specification](/reference/openapi/).

## Projects API

### List Projects
`GET /api/projects`

### Create Project
`POST /api/projects`

### Get Project
`GET /api/projects/{namespace}/{slug}`

`remote`, the internal storage address the project's repository lives at, is
included only for callers who can write to the project. Everyone else clones
from `https://<host>/<namespace>/<slug>.git`.

### Provenance
`GET /api/projects/{namespace}/{slug}/provenance`

The merged changes' provenance records (agent, model, prompt hash, evaluation
score), newest first, for anyone who can read the project. `limit` is a
positive integer up to 200; a missing or invalid value returns 50.

### Import from GitHub
`POST /api/projects/{namespace}/{slug}/import`

See the [Importing from GitHub guide](/guides/importing/) for the
available options, how to track an import's progress, and keeping the project
in sync with its source.

### Check a policy file
`POST /api/projects/{namespace}/{slug}/policy/check`

Checks a policy file's text with the merge gate's own rules before you commit
it. Send `{"content": "<the file's text>"}`, and `"format": "json"` for a
`stratum.config.json` (the default is YAML, as for `.stratum/policy.yaml`). The
answer is `valid`, `errors` (each with `line`, `column` and `message`) and the
`evaluators` the gate would run. It also says which policy the project's
changes meet now: `policySource` is `repository`, `org_default` or `none`, and
`policySourceLabel` gives it in the words the pages use ("This repository's
policy file", "Your organization's default policy" or "No policy"). Those two
are read the way the gates read the policy, and left out when it can't be read
just now. Nothing is stored.
Anyone who can read the project may call it, but it's a `POST`, so a read-only
API token is refused. Text over 64 KB is refused with `413`. The CLI's
`stratum policy check` and the MCP tool `stratum_check_policy` use it; see
[Getting started](/guides/getting-started/#3-write-your-evaluation-policy).

### Delete Project
`DELETE /api/projects/{namespace}/{slug}`

Permanently deletes a project and **all** associated data (repo + workspace
forks, changes, issues, events, metrics, webhooks). **Project admins only:**
a personal project's owner, or, for an organization's project, the
organization's owner or one of its admins. A member with write through a team
can't. The request body must confirm the exact path:

```json
{ "confirm": "@namespace/slug" }
```

Agent tokens, and OAuth grants bound to an agent, can't delete a project, even
one their owner may delete: a person must delete it while signed in. An agent
gets `403` before anything else is checked:

```json
{ "error": "Agent credentials cannot delete projects. A signed-in owner must delete the project.", "code": "AGENT_NOT_ALLOWED" }
```

Returns `202 Accepted` with `{ "status": "deleting", "jobId": "del_…" }` — the
cascade runs asynchronously and is idempotent/resumable. A mismatched `confirm`
returns `400`. A member of the owning organization with write who isn't an
admin gets `403`; anyone else who can't delete it gets `404`, the same as a
missing project. The deletion's `deletion.requested` audit entry records who
asked, and its `deletedAs` says whether as the project's owner (`owner`) or as
an admin of the organization that owns it (`org_admin`). The project settings
page shows the delete form to the same people.

### Move a project into an organization
`POST /api/projects/{namespace}/{slug}/move`

Moves a project from your personal namespace into an organization, so
`@ada/api` becomes `@acme/api`. The project keeps its id, repository,
branches, workspaces, changes, issues, settings and secrets. From then on the
organization owns it: every member can see it at the level their team grants,
and every token bound to the organization covers it. A project can't be moved
back out of an organization this way.

**Owner only**, and you must be an **admin of the organization** (its
second-factor and IP rules apply). Agent tokens and tokens limited to one
project can't move a project. The body names the organization and confirms the
project's current path:

```json
{ "org": "acme", "confirm": "@ada/api" }
```

Returns `200` with `{ "project": {…}, "from": "@ada/api", "to": "@acme/api" }`.

| Status | `code` | When |
|---|---|---|
| `400` | — | `org` is missing, or `confirm` isn't the exact path |
| `403` | `NOT_ORG_ADMIN` | You aren't an admin of the organization |
| `403` | `TOKEN_CANNOT_MOVE` | The token is limited to one project or organization |
| `403` | `PRIVATE_LIMIT` | A private project would put the organization over its private-project limit |
| `404` | — / `ORG_NOT_FOUND` | You don't own the project, or the organization doesn't exist |
| `409` | `ALREADY_IN_ORG` | The project already belongs to an organization |
| `409` | `TARGET_TAKEN` | The organization already has a project at that name, or one that moved away from it |
| `409` | `CHANGE_EVALUATING` | A change is still being evaluated |
| `409` | `IMPORT_RUNNING` | An import or sync is still running |
| `409` | `TARGET_DELETING` | The project is being deleted |
| `409` | `GITHUB_NOT_LINKED` | The project is linked to a GitHub repository whose Stratum GitHub App installation isn't linked to the organization; link it in the organization's settings first |
| `409` | `MOVE_IN_PROGRESS` | Another move of this project, into a different organization, is still running |
| `503` | `MOVE_UNAVAILABLE` | The move couldn't start just now; try again |

Workspace remotes keep working, since they don't contain the project's path.
Links, API calls and git remotes that use the old path are forwarded to the new
one for anyone who can read the project: a `302` for a page or a `GET`, a `307`
(method and body kept) for anything else. Anyone else still gets `404`, so a
private project's new home isn't shown. Forwarding stops once someone creates a
new project at the old path.

### List Branches

`GET /api/projects/{namespace}/{slug}/branches`

Returns `{ defaultBranch, branches: [{ name, oid }], truncated, totalBranchCount }`.
Read from the remote's ref advertisement, so the cost does not grow with the
branch count. Capped at 200 — `truncated` says so explicitly, and the default
branch is never the entry dropped.

### Create Branch

`POST /api/projects/{namespace}/{slug}/branches`

```json
{ "name": "release/2.x", "startPoint": "trunk" }
```

`startPoint` may be a branch name or a full 40-character commit sha, and
defaults to the default branch's tip. Short shas and **tag names** are refused:
a tag can point at a non-commit, its peeled commit is not advertised on the push
path, and a tag may sit outside both the default branch's history and the tag
set a backup captures — so a branch created from one could fail to push or
vanish on restore. The new ref can only point at an object the repository
already holds, so branch creation cannot introduce content that has not passed
the change gate.

A branch started from the default branch or another branch only writes the ref,
so it costs the same on any size of repository. So does a full sha start point
within the last 5,000 commits of the default branch's first-parent history. A
sha further back, or reachable only through a merge, is checked against the
default branch's full history, so it takes longer on a large repository.

**Writers only** (a non-writer gets `404`). `400` for an invalid name or an
unresolvable start point. Three distinct `409`s: `BRANCH_EXISTS` if the name is
taken (also when another request creates it while this one is in flight; the
existing branch is never moved), `BRANCH_NAME_CONFLICT` if it collides with an existing ref path (`release`
when `release/2.x` exists — git stores refs as paths, so one cannot be both a
file and a directory), and `NO_DEFAULT_BRANCH` if the configured default branch
is not advertised by the remote and there is therefore nothing to default to.

### Delete Branch

`DELETE /api/projects/{namespace}/{slug}/branches/{name}`

Hierarchical names are passed as real path segments
(`.../branches/release/2.x`); a percent-encoded slash (`release%2F2.x`) names
the same branch, since each path segment is decoded individually.
**Writers only.** The default branch cannot be deleted —
`409 DEFAULT_BRANCH_PROTECTED`.

### List Tags

`GET /api/projects/{namespace}/{slug}/tags`

Returns `{ tags, truncated, totalTagCount }`, with tags in ascending name order.
Each tag is:

| Field | Meaning |
|-------|---------|
| `name` | Tag name, without `refs/tags/`. |
| `oid` | What the ref points at: the tag object for an annotated tag, the target itself for a lightweight one. |
| `targetSha` | The commit the tag resolves to, or `null` when it could not be determined. |
| `annotated` | `true` for an annotated tag. |
| `message`, `tagger`, `timestamp` | Annotated tags only: the tag's message, its tagger as `Name <email>`, and the tagger time in epoch seconds. |
| `unresolvable` | `true` when the tag's object or target could not be read. The tag is still listed. |

Tag names come from the remote's ref advertisement, so a listing normally does
not clone the repository. The exception is a tag whose details are not stored
yet. The repository is cloned to read it, and the details are then remembered.
The first request after a new tag is pushed is therefore slower. A tag that could
not be resolved, or whose details come to more than 64 KB once stored (in
practice, a very long message), is not remembered. Every
request that lists such a tag clones the repository again, and `unresolvable`
can be `true` on any of those requests.

Capped at 200, keeping the highest-sorting names; `truncated` says so explicitly
and `totalTagCount` is the number the repository actually has. Readable by anyone
who can read the project.

### Push mirror

Keeps a GitHub repository a read-only, fast-forward-only copy of the project's
default branch and tags. The [push mirror guide](/guides/push-mirror/)
covers setup, the GitHub App permissions it needs, and recovery.

Every endpoint is for **project admins**: the project's owner, or an owner or
admin of the organization that owns it. A writer who is not an admin gets `403`,
anyone else `404`, and an agent `401`.

#### Get the mirror
`GET /api/projects/{namespace}/{slug}/mirror`

```json
{
  "mirror": {
    "repo": "acme/widgets",
    "url": "https://github.com/acme/widgets",
    "enabled": true,
    "state": "ok",
    "pending": false,
    "lastPushedSha": "9f2c1e7a…",
    "lastPushedAt": "2026-11-09T10:15:02.000Z",
    "lastAttemptAt": "2026-11-09T10:15:00.000Z",
    "lastError": null,
    "nextAttemptAt": null,
    "attempts": 0,
    "acceptPullRequests": false,
    "requireContributorAgreement": false,
    "autoImportDependencyUpdates": false
  }
}
```

`mirror` is `null` when the project has none. `state` is one of `idle`,
`pushing`, `ok`, `retrying`, `failed`, `diverged`. `pending` is true while a
push has been requested and has not completed.

The same object is the `mirror` field of
`GET /api/projects/{namespace}/{slug}/sync/status`, for anyone who can read the
project. Readers without write access do not get `lastError`, `nextAttemptAt`
or `attempts`, and the sync status itself leaves out `lastSyncError`,
`autoSyncEnabled` and the import job's `logs` and `errors` for them: they see
the state, not the raw failure text. `GET …/import/status` and
`GET …/import/stream` answer readers the same way, with empty `logs` and
`errors`.

#### Configure the mirror
`PUT /api/projects/{namespace}/{slug}/mirror`

```json
{
  "repo": "acme/widgets",
  "enabled": true,
  "acceptPullRequests": true,
  "requireContributorAgreement": true,
  "autoImportDependencyUpdates": false
}
```

`repo` is `owner/repository` on GitHub. `enabled` defaults to `true`. `POST` to
the same path does the same thing.

`acceptPullRequests` brings pull requests opened against the mirror's default
branch into the project as `external` changes, and `requireContributorAgreement`
makes importing one need a maintainer's confirmation. A dependency update
imported automatically is the exception: a bot is not a contributor, so no
confirmation is asked for or recorded.
`autoImportDependencyUpdates` imports Dependabot's and Renovate's updates to
manifests and lockfiles without a maintainer, when every fixed check passes; it
needs `acceptPullRequests`. All three are off for a new mirror and are left
unchanged when omitted. See
[Pull requests on the mirror](/guides/mirror-pull-requests/) and its
[Dependency updates](/guides/mirror-pull-requests/#dependency-updates)
section.

The target is checked against GitHub before it is saved, whether or not the
mirror is enabled; only disabling an existing mirror skips the check. Saving an
enabled mirror queues a push. Enabling a mirror also stops the project syncing from its source
and promoting changes to GitHub pull requests (`409 PUSH_MIRROR_ENABLED` on
those endpoints).

| Status | `code` | Meaning |
|---|---|---|
| `400` | `invalid-repo` | `repo` is not `owner/repository` |
| `403` | `not-authorized` | The App installation is not linked to the project's owner |
| `403` | `no-permission` | The App lacks **Contents: read and write** on the repository |
| `409` | `not-installed` | The App is not installed on the repository |
| `409` | `taken` | The repository is connected to another Stratum project |
| `409` | `deleting` | The project is being deleted |
| `502` | `github` | GitHub could not be reached |
| `503` | `not-configured` | The GitHub App is not configured on this instance |

#### Resume the mirror
`POST /api/projects/{namespace}/{slug}/mirror/resume`

Clears a `failed` or `diverged` state and queues a push. Returns `202` with the
mirror. It never forces: a repository that is still diverged is reported as
diverged again. On a healthy mirror it queues a push now.

#### Remove the mirror
`DELETE /api/projects/{namespace}/{slug}/mirror`

Deletes the configuration and status. The GitHub repository is not changed.

#### Resync from GitHub (break-glass)
`POST /api/projects/{namespace}/{slug}/resync`

Fast-forwards the project's default branch to the same branch on GitHub. This
is the one exception to the read-only mirror, for a fix that had to land on
GitHub while Stratum could not merge. **The commits it brings in are not
evaluated.** Read [the guide](/guides/push-mirror/#break-glass-resync-from-github)
before you use it.

Project admins only, as above. In addition, an OAuth grant with write scope is
refused with `403 ADMIN_REQUIRES_DIRECT_CREDENTIAL`: use a browser session or a
personal API token with the `read_write` scope. A read-only token or grant is
refused first, with `403 TOKEN_SCOPE_INSUFFICIENT`. The organization's second-factor policy and
IP allowlist apply.

The source is the project's push mirror repository, or, for a project with no
mirror, its linked GitHub repository. The request cannot choose it.

```json
{ "expectedSha": "9f2c1e7a0b3d4c5e6f708192a3b4c5d6e7f80910" }
```

The body is optional. `expectedSha` is the full 40-character SHA that GitHub's
branch must be at; any other commit there is refused. `dryRun` (a JSON boolean,
default `false`) asks what the resync would do without doing it; see
[Dry run](#dry-run) below.

`200` with `"status": "fast-forwarded"`:

```json
{
  "status": "fast-forwarded",
  "branch": "main",
  "source": { "kind": "mirror", "repo": "acme/widgets" },
  "oldSha": "4b825dc6…",
  "newSha": "9f2c1e7a…",
  "commits": [{ "sha": "9f2c1e7a…", "summary": "Fix the merge queue deadlock", "author": "Ada" }],
  "commitCount": 1,
  "commitsTruncated": false,
  "evaluated": false,
  "mirror": { "repo": "acme/widgets", "state": "ok", "pending": true }
}
```

`200` with `"status": "up-to-date"` when the project already contains GitHub's
commit. It carries `branch`, `source`, `projectSha`, `upstreamSha` and `mirror`.
The branch was not moved. A push mirror that was `failed` or `diverged` is
still resumed, with a `mirror.resumed` audit entry, as after a fast-forward.

`source.kind` is `mirror` or `source`. `commits` holds at most 50 entries,
newest first. `mirror` is the mirror after the resync, or `null`.

A refusal carries `code`, and `projectSha` and `upstreamSha` when it knows them.
Nothing was changed, except where the table says the outcome is unknown.

| Status | `code` | Meaning |
|---|---|---|
| `400` | `RESYNC_INVALID_SHA` | `expectedSha` is not a full 40-character SHA |
| `400` | `RESYNC_INVALID_BODY` | The body is present but is not a JSON object. An empty body is accepted and means no pin |
| `400` | `RESYNC_INVALID_DRY_RUN` | `dryRun` is present but is not `true` or `false` |
| `403` | `ADMIN_REQUIRES_DIRECT_CREDENTIAL` | An OAuth grant was used |
| `403` | `GITHUB_APP_NOT_AUTHORIZED` | The App installation is not linked to the project's owner |
| `403` | `GITHUB_APP_PERMISSION_DENIED` | The App lacks **Contents: read** on the repository |
| `409` | `RESYNC_NO_UPSTREAM` | The project has no push mirror and no linked GitHub repository |
| `409` | `RESYNC_DIVERGED` | The two branches have diverged; the error names both commits |
| `409` | `RESYNC_SHA_MISMATCH` | GitHub's branch is not at `expectedSha` |
| `409` | `RESYNC_PROJECT_MOVED` | A merge landed while the resync was running; run it again |
| `409` | `RESYNC_UPSTREAM_BRANCH_MISSING` | The GitHub repository has no branch with the default branch's name |
| `409` | `RESYNC_PROJECT_BRANCH_MISSING` | The project has no commits; a resync does not populate it |
| `409` | `GITHUB_APP_NOT_INSTALLED` | The App is not installed on the repository |
| `409` | `TARGET_DELETING` | The project is being deleted |
| `502` | `GITHUB_ACCESS_DENIED` | GitHub refused the App's token for the repository |
| `502` | `RESYNC_UPSTREAM_UNAVAILABLE` | GitHub could not be read |
| `502` | `RESYNC_PROJECT_UNAVAILABLE` | The project's repository could not be read |
| `502` | `RESYNC_HISTORY_INCOMPLETE` | The history between the two commits could not be read completely |
| `502` | `RESYNC_PUSH_REJECTED` | The project's repository refused the fast-forward |
| `502` | `RESYNC_FAILED` | The resync failed. **The outcome may be unknown**: check the branch before you retry |
| `503` | `GITHUB_APP_NOT_CONFIGURED` | The GitHub App is not configured on this instance |
| `504` | `RESYNC_PUSH_TIMEOUT` | The push did not finish in time. **The outcome is unknown**: check the branch before you retry |

A fast-forward writes `branch.resync_requested` and `branch.resynced` audit
entries and emits a `branch.resynced` event. The settings page posts a form to
the same path with `confirm` (the source `owner/repository`, typed out) and an
optional `expected_sha`; a form post is answered with a redirect.

##### Dry run

`{"dryRun": true}` (with or without `expectedSha`) runs every check a resync
runs — the same permissions, the App's access to the repository, both
branches, the pin and the fast-forward test — and stops before the push. It
needs the same permission as a resync and is refused the same way.

`200` when the resync would succeed:

```json
{
  "dryRun": true,
  "status": "would-fast-forward",
  "branch": "main",
  "source": { "kind": "mirror", "repo": "acme/widgets" },
  "projectSha": "4b825dc6…",
  "upstreamSha": "9f2c1e7a…",
  "commits": [{ "sha": "9f2c1e7a…", "summary": "Fix the merge queue deadlock", "author": "Ada" }],
  "commitCount": 1,
  "commitsTruncated": false,
  "mirrorWouldResume": false,
  "mirror": { "repo": "acme/widgets", "state": "ok", "pending": false }
}
```

`status` is `would-fast-forward` or `up-to-date` (then `commits` is empty and
`commitCount` is `0`). `projectSha` is the project's head, `upstreamSha`
GitHub's. `commits` holds at most 20 entries, newest first, with each summary
cut to at most 200 characters; `commitCount` is always the full count.
`mirrorWouldResume` says whether the real resync would resume a mirror that is
`failed` or `diverged`. `mirror` is the mirror as it is now.

When the resync would be refused, the dry run answers with the same status,
`code` and message as the table above, plus `"dryRun": true`. The one
exception is a run that fails without reporting back (`RESYNC_FAILED`, 502):
its message says the dry run moved nothing, where the real call's says it is not
known whether the branch moved. The codes that
only a push can produce (`RESYNC_PROJECT_MOVED`, `RESYNC_PUSH_REJECTED`,
`RESYNC_PUSH_TIMEOUT`) cannot come from a dry run.

A dry run changes nothing: no branch moves, no event or webhook is sent, and
the mirror is neither resumed nor pushed. It writes one audit entry,
`branch.resync_dry_run`, with its result. It is JSON only; the settings form
has no dry run.

### Merge freeze

Stops every merge into one project while a cutover or a rollback runs. While
merges are frozen, `POST /api/changes/{id}/merge` and the
[batch merge](#merge-a-batch) answer `409 MERGE_FROZEN` for everyone,
people and agents, with or without `force`. Nothing else changes: changes can
still be opened, evaluated, reviewed and promoted, and a
[break-glass resync](#resync-from-github-break-glass) still runs.

A freeze also waits out a merge whose final push was already under way when
it was written. Freezing answers once every such merge has finished, or after
about 30 seconds if one has not, and names the changes that merged in the
meantime (see [Freeze or lift](#freeze-or-lift)). The answer says which of the
two happened. When the answer says `"settled": true`,
no merge can land on `main` until the freeze is lifted. One thing can still
move it: the post-merge check of a merge that landed before the freeze does not
wait for the freeze, so if that check fails, its automatic revert can still
push a revert commit. When the answer says `"settled": false`, the freeze is on
all the same, but Stratum could not confirm that a merge in flight has
finished: read the project's `main`, wait a minute, and read it again. No merge
should have landed; the only new commit you might see is such a revert.

#### Get the freeze
`GET /api/projects/{namespace}/{slug}/merge-freeze`

```json
{
  "frozen": true,
  "reason": "Forge mode cutover",
  "frozenBy": "jordan",
  "frozenAt": "2026-12-16T15:04:05.000Z"
}
```

Anyone who can write to the project can read it, agents included. When merges
are open, `frozen` is `false` and the other three fields are `null`. `frozenBy`
is the username of the admin who froze merges, or `null` if that account no
longer exists.

#### Freeze or lift
`PUT /api/projects/{namespace}/{slug}/merge-freeze`

```json
{ "frozen": true, "reason": "Forge mode cutover" }
```

```json
{ "frozen": false }
```

`reason` is optional, at most 200 characters, and only accepted with
`"frozen": true`. Control characters in it are replaced with spaces. Freezing a
project that is already frozen replaces the reason, who froze it and when.
Lifting a freeze that is not on does nothing. A lift lifts only the freeze it
read: if someone freezes merges again between that read and the write, even in
the same millisecond, the newer freeze stands and the lift answers `409 MERGE_FREEZE_CHANGED`. The answer
is the freeze as it is now, in the shape above. `POST` to the same path does the same thing; the
settings page posts a form with `frozen` set to `true` or `false` and is
answered with a redirect.

Freezing waits, after the freeze is written, for any merge that was already
pushing, and its answer adds four fields to the shape above:

```json
{
  "frozen": true,
  "reason": "Forge mode cutover",
  "frozenBy": "jordan",
  "frozenAt": "2026-12-16T15:04:05.000Z",
  "settled": true,
  "landedWhileFreezing": [{ "changeId": "chg_0a1b2c", "title": "Fix the login redirect" }],
  "landedTruncated": false,
  "message": "Merges are frozen: any merge that was already landing has finished, and no new merge can start. 1 change merged while the freeze was being set, and is on main: chg_0a1b2c."
}
```

- `settled` is `true` when every merge that was landing when the freeze was
  written has finished, so no more merges can land. A post-merge check's
  automatic revert of a merge that landed before the freeze can still push a
  revert commit. It is `false` when Stratum
  could not confirm that within about 30 seconds, or could not ask. The freeze
  stands either way; it is never lifted because of this.
- `landedWhileFreezing` lists the changes recorded as merged since the request
  began, at most 20, oldest first. They are on `main`. It is `null` if they
  could not be read.
- `landedTruncated` is `true` when more than 20 changes merged in that time,
  so `landedWhileFreezing` names only the first 20; read `main` for the rest.
  It is `false` otherwise, including when the list could not be read.
- `message` says the same in a sentence, and what to check when `settled` is
  `false`.

The settings page shows the same outcome after its redirect.

Project admins only: the project's owner, or an owner or admin of the
organization that owns it. A writer who is not an admin gets `403`, anyone else
`404`, and an agent `401`. An OAuth grant (MCP, the CLI's sign-in) is refused
with `403 ADMIN_REQUIRES_DIRECT_CREDENTIAL`, even when the account behind it is
an admin: use a browser session or a personal API token with the `read_write`
scope. The organization's second-factor policy and IP allowlist apply. This
endpoint is not available as an MCP tool.

Freezing writes a `project.merge_frozen` audit entry, with the reason. Lifting
writes `project.merge_unfrozen`, with the freeze it ended: who set it, when and
why. Each entry is written in the same transaction as the change to the freeze,
so the freeze never changes without one.

### Who could approve a change
`GET /api/projects/{namespace}/{slug}/approvers`

The people with write access to the project or more, and whether each meets the
owning organization's sign-in rules for the change page today. An approval is
given on that page, in a browser session, by someone other than the change's
author, so a maintainer who can't sign in there can't approve.
`npm run cutover:check -- preflight` reads this for its "Second maintainer" box.

```json
{
  "approvers": {
    "rules": { "requireSecondFactor": true, "requireSso": false, "ipAllowlist": false },
    "people": [
      {
        "username": "jordan",
        "access": "admin",
        "self": true,
        "kind": "person",
        "meetsSignInRules": true,
        "secondFactor": "passkey",
        "singleSignOn": false,
        "missing": []
      },
      {
        "username": "sam",
        "access": "write",
        "self": false,
        "kind": "person",
        "meetsSignInRules": false,
        "secondFactor": "none",
        "singleSignOn": false,
        "missing": ["a passkey (the org requires a second factor)"]
      }
    ],
    "truncated": false
  }
}
```

- People listed: the project's owner, or for an organization's project its
  owner, its admins (`access: "admin"`) and members on a team with write or
  admin (`access: "write"`). Accounts that are disabled or being deleted are
  left out. Agents can't approve and are never listed. `self` marks you.
- At most 500 people are listed, by username. `truncated: true` says more
  have write access or more, so a person missing from `people` may still be
  able to approve.
- `secondFactor` is how the person would pass a second factor: `passkey` when
  the account has one, `single sign-on` when its own address is on one of the
  organization's active, verified SSO domains (the identity provider's sign-in
  counts), otherwise `none`. Where the organization requires a second factor,
  `none` means `meetsSignInRules: false`, and `missing` says so.
- `singleSignOn` says the person signs in through the organization's identity
  provider when the organization requires single sign-on
  (`rules.requireSso`). They can, so it is never missing.
- The IP allowlist depends on where a person signs in from, so `rules.ipAllowlist`
  reports it and no person is judged by it.

People are named by username, never by address. Project admins only, since it
says who has a passkey: a member who can see the project gets `403`, anyone
else `404`, and an agent or a caller with no credential `401`. The
organization's second-factor policy and IP allowlist apply to you too.

### Dismissing the setup card
`POST /api/projects/{namespace}/{slug}/setup/dismiss`

The project page shows the project's admins a "Set up this project" card until
every item on it is done: the GitHub App reaches the repository, a policy
applies, someone pays for AI review, a change has a verdict, and someone other
than you can see the project (or an invite is open). This route hides the card
for every admin of the project, for good. It takes no body and answers
`{ "dismissed": true }`; the page's form is sent back to the project page.

Project admins only, people only: a writer who isn't an admin gets `403`,
anyone else `404`, and an agent or a caller with no credential `401`. A browser
form needs a same-origin `Origin`, as every write from a session does.

### Browsing a branch

`GET .../files`, `.../content`, and `.../log` accept `?ref=<branch>`, defaulting
to the project's default branch. Branch names only: an unknown ref is a `404`
(never a silent fall back to the default), and a name that is both a branch and
a tag is a `409 AMBIGUOUS_REF` rather than a guess at which was meant. The
response echoes the `ref` actually read.

`GET .../log` lists the branch's full history, as `git log` and GitHub's commit
list do: every commit reachable from the tip, including the commits a merge
brought in, not only the merge commits on the branch itself. Newest first by
commit date; between commits with the same date, the one reached first comes
first. `?depth=` sets how many, 20 by default and at most 50. The repository
overview's recent commits are the same list.

`GET .../files` lists at most 200,000 files and folders. A repository with more
is answered with `413 ARTIFACTS_TREE_TOO_LARGE` rather than a partial list. Where
the tree has to be read folder by folder instead, more than 500 folders gets the
same answer.

## Workspaces API

### List Workspaces
`GET /api/workspaces/{namespace}/{slug}/workspaces`

Needs write access to the project. A workspace is an in-progress fork, so even
on a public project the list (and each workspace's git remote) is for the
people who can write to it; anyone else gets `404`, as for a project they
cannot see.

### Request IDs

Every answer from these endpoints carries an `X-Request-Id` header, refusals
included (`401`, `403`, `429`), and an answer with a `5xx` status also carries
it as `requestId` in its JSON body:

```json
{ "error": "Internal error", "requestId": "3f0c9b1e-…" }
```

The id is logged with the failure on the server. Quote it when you report one.

### Who may write a workspace

A workspace belongs to the person who created it. Commits, updates, remote
credentials, pushes over git and deletes on it are for its creator (and their
agents, which act as them) and for the project's admins: a personal project's
owner, or the owner or an admin of the organization that owns it. The admin
override is for the admin as a person: an agent acting for an admin writes only
the workspaces its owner created, and gets the same `404` as any other
non-creator on another member's workspace. A workspace from before creators
were recorded is for the project's admins alone, and on a personal project for
its owner's agents too.

### Locked Workspaces

A workspace whose work was turned down is locked: once it has no open change
and its newest settled change was rejected (by a maintainer, or by closing its
pull request), commits, updates, remote credentials and new changes on it are
refused with `409 WORKSPACE_LOCKED` (with `rejectedChangeId`), and a `git push`
to it is refused in-protocol with the same words. Its writers can still read
and clone it. To continue the work, start a new workspace.

### Create Workspace
`POST /api/workspaces/{namespace}/{slug}/workspaces`

Body: `{ "name": "fix-retries" }`, or `{}` for a generated name (`ws-` and a
timestamp). Answers `201` with the workspace's name and git remote.

- **Name in use:** `409 WORKSPACE_NAME_TAKEN` when the name is already used by
  a workspace or a project's repository, in this project or in any other:
  workspace and project repositories share one namespace. Pick another name,
  or leave it out. The answer does not say where the name is used.
- **Storage failure:** `502 ARTIFACTS_ERROR` when the workspace's repository
  could not be created for another reason. Nothing is recorded; try again.
- **Record failure:** `500` when the repository was created but the workspace
  could not be recorded. The server then checks for the record: when it is
  confirmed missing, the new repository is deleted again. Deleting it is best
  effort. A record that landed after all keeps its repository: the workspace
  exists. If the delete fails, the record cannot be checked, or the record
  found names another repository, the new repository is kept and logged with
  the workspace's name, and an operator may need to remove it; until then its
  name stays taken. Try again, with another name if
  the first answers `409 WORKSPACE_NAME_TAKEN`.

### Commit Changes
`POST /api/workspaces/{name}/commit`

Writes, patches, deletes and renames files, and sets file modes, on the
workspace as one commit, and answers with what the commit holds.
Backs the MCP tool `stratum_commit` and the CLI's `stratum commit`.

```bash
curl -X POST https://stratum.example.com/api/workspaces/fix-retries/commit \
  -H "Authorization: Bearer $STRATUM_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "projectId": "0f1e2d3c-…",
    "message": "Bump retry limit and move backoff",
    "files": { "src/retry.ts": "…full new contents…" },
    "patch": { "package-lock.json": "@@ -12,7 +12,7 @@\n …" },
    "delete": ["src/old-retry.ts"],
    "rename": { "src/backoff.ts": "src/retry/backoff.ts" },
    "mode": { "src/retry/backoff.ts": "100755" }
  }'
# → 200 {"workspace":"fix-retries","commit":"…","filesChanged":["src/retry.ts"],
#        "patched":["package-lock.json"],"deleted":["src/old-retry.ts"],
#        "renamed":{"src/backoff.ts":"src/retry/backoff.ts"},
#        "modes":{"src/retry/backoff.ts":"100755"},
#        "landed":{"tree":"…","paths":[{"path":"package-lock.json","change":"modified",
#          "oid":"…","size":198912,"mode":"100644"},…]}}
```

- **`files`:** path to complete new contents (text). Required unless one of the
  other four (`patch`, `delete`, `rename`, `mode`) has an entry.
- **`patch`:** path of a tracked UTF-8 text file to a unified diff for it, such
  as one file's section of `git diff` (hunks required, `---`/`+++` headers
  optional and, when present, naming the same path). It is applied to the file
  as the workspace has it now, with no fuzz, so only the changed lines travel.
- **`delete`:** paths of tracked files to remove.
- **`rename`:** a tracked file's current path to its new path. The file keeps
  its exact bytes and mode.
- **`mode`:** a path to `100755` (executable) or `100644`, for a path the
  commit writes, patches or renames to, or a file already in the workspace.
  Without it a new file is `100644` and an existing one keeps its mode.
- **`diff`:** the whole output of `git diff --binary <base>`, applied as
  `git apply` would: changed, new, deleted and renamed files, mode changes and
  binary patches, in one commit. Sent alone (`files` empty, none of the other
  four). Each file whose content changes is checked against the blob ids on
  its `index` line, before and after; a mode-only change or a pure rename has
  no `index` line, so there is nothing to check. Symlinks and submodules are
  refused.
- **`base`:** required with `diff`: the workspace head commit the diff was made
  against, or that commit's tree id (what an earlier commit's `landed.tree`
  reported), 7 to 40 hex digits. A base that is not 7 to 40 hex digits (for
  example `main`) is refused with `400`; a well-formed base that is not the
  head or its tree is refused with `409` and code `STALE_BASE`, naming the
  head.
- **`sha256`:** optional with `diff`: the hex sha256 of the diff text as sent.
  A mismatch is refused as "the diff arrived changed in transit".
- **`diff` (answer):** with a diff, the `added`, `modified`, `deleted`,
  `renamed` and `modes` it staged.
- **`upload`:** finishes an upload sent to `commit-parts` (below): the id its
  first part returned. Sent alone, like `diff`, with **`parts`** (how many were
  sent) and **`sha256`** (required: of the whole diff text, or of the bundle
  file). A diff upload also needs `base` and a `message`; a bundle upload lands
  its own commits, so `message` is ignored, and takes an optional **`ref`**
  naming the bundle ref to land when there is more than one. A missing or extra
  part is refused by number; an upload that belongs to someone else, another
  workspace, or expired is answered `404`. A finished commit deletes the upload.
- **`bundle` (answer):** with a bundle, the `ref` landed, the `head` it landed
  on, the `tip`, the number of `commits` and the `changed` paths.
- **`landed` (answer):** the new tree id, every path whose blob or mode the
  commit changed relative to its parent, and each path the request wrote,
  patched, renamed to or gave a mode that it left as it was. Each comes with
  `change` (`added`, `modified`, `deleted` or `unchanged`) and, for a file,
  its blob `oid`, `size` in bytes and `mode`, read back from the commit.
  `unchanged` means the path already held exactly that blob and that mode.
  Left out only if the read-back fails; the commit stands either way.
- **Refused with nothing committed:** a request with no entry in any of the
  five, a path named twice across `files`,
  `patch`, `delete` and `rename` (`mode` may also name a path the commit
  writes, patches or renames to), a
  path inside `.git` (any case) or outside the repository, a delete, rename or
  patch of a path that is not a file in the workspace, a rename onto an
  existing path, a patch whose context does not match or that names another
  file, a patch of a binary file, a mode other than `100644` or `100755`, and a
  mode for a path that is neither written nor in the workspace. A refused hunk,
  in `patch` or `diff`, names the file, the hunk's number and header, and the
  line within the diff, with the likely cause.
- **Limits:** 2,000 paths per commit, all five kinds counted together; 25 MiB
  in all; 10 MiB per file or patch, and per patched result.
- **Who may commit:** project write access and workspace write access (its
  creator or a project admin; see [Who may write a
  workspace](#who-may-write-a-workspace)). Every other refusal is a `404`.
- **Storage failure:** `502 ARTIFACTS_ERROR` when the workspace's repository
  failed the clone or the push, for example `Git error: Failed to push to
  remote`. The request was fine: send it again as it was. An `upload` is kept
  until a commit with it lands, so the retry can use the same one.

### Send a Commit Part
`POST /api/workspaces/{name}/commit-parts`

Stores one part of a large diff or a git bundle, for `POST /commit` to finish
with `upload`. Backs the MCP tool `stratum_commit_part`. Needs the same write
access as a commit.

```bash
curl -X POST https://stratum.example.com/api/workspaces/fix-retries/commit-parts \
  -H "Authorization: Bearer $STRATUM_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "projectId": "0f1e2d3c-…", "kind": "diff", "part": 1,
        "data": "diff --git a/src/retry.ts …", "sha256": "4b1d…" }'
# → 200 {"upload":"upl_3f0c…","kind":"diff","received":[1],"bytes":901120,
#        "expiresAt":"2026-12-12T19:30:00.000Z"}
```

- **`kind`:** `diff` (text of `git diff --binary`) or `bundle` (base64 of a
  git bundle, `base64 -w0 <file>`).
- **`upload`:** the id the first part's answer gave; leave it out to start.
- **`part`:** the part's number, 1 to 64. Parts are joined in number order.
- **`data`:** the part's text, at most 1 MiB.
- **`sha256`:** of `data` exactly as sent. A mismatch is refused as
  "arrived changed in transit". The same part sent again with the same sha256
  is a no-op; with a different one it is refused.

An upload holds at most 25 MB of diff (or a bundle of that size), belongs to
the caller, project and workspace that started it, and expires an hour after
its first part. A caller can have at most four uploads open at once.

### Update a Workspace from the Default Branch
`POST /api/workspaces/{namespace}/{slug}/workspaces/{name}/update`

Brings the workspace up to date with the project's default branch, on the
server. Backs the MCP tool `stratum_update_workspace`. Use it when a promotion
is refused because the workspace's `.github/` differs and the change doesn't
edit `.github/`, or when the change's pull request conflicts with `main`. Sync
the project first so it holds GitHub's latest `main`.

```bash
curl -X POST https://stratum.example.com/api/workspaces/@acme/billing/workspaces/fix-retries/update \
  -H "Authorization: Bearer $STRATUM_TOKEN"
# → 200 {"workspace":"fix-retries","branch":"main","status":"merged",
#        "previousHead":"…","head":"…","projectTip":"…",
#        "landed":{"tree":"…","paths":[{"path":".github/workflows/ci.yml","change":"modified",…}]},
#        "evaluations":[{"changeId":"chg_…","status":"evaluating","runId":"erun_…"}]}
```

- **What it merges:** the project's own default branch at its current tip, read
  on the server. It takes no body, so there is no ref or commit for a caller to
  name. The result is a merge commit (a fast-forward when the workspace has no
  commits of its own), never a rebase, so nothing is force-pushed.
- **`status`:** `up_to_date` (nothing merged), `fast_forwarded` or `merged`.
  `landed` lists what the update brought into the workspace, in the shape
  `POST /api/workspaces/{name}/commit` uses.
- **Evaluation:** after a fast-forward or merge, the workspace's open changes
  (the 5 newest) are evaluated again, with the same run that a push followed
  by `POST /api/changes/{id}/evaluate` starts. Each is listed in
  `evaluations` as `evaluating`, `failed` (started but could not finish; the
  change records why) or `skipped` (could not start); a change not listed was
  not evaluated. Poll each `evaluating` change until it leaves `evaluating`. A
  promoted change goes back to `evaluating` too (`wasPromoted: true`); its pull
  request keeps the old revision until you promote it again once it is
  accepted. Approvals given before the update are dismissed by that run, since
  the change's base moved.
- **Finishing an interrupted update:** when the open changes could not be read
  the answer says `evaluationsIncomplete: true`. An `up_to_date` update still
  evaluates any open change not yet evaluated against the project's current
  tip, so calling it again finishes the job.
- **Conflicts:** `409 WORKSPACE_UPDATE_CONFLICT` and nothing is written. The
  clashing paths are in `conflicts` (and `reasons`); it is empty when git can't
  name them file by file, or the histories share no commit. To resolve: make each
  clashing file match the default branch with a commit, update again, then
  re-apply your edits to those files in a new commit.
- **Other refusals:** `409 WORKSPACE_MOVED` when a push lands on the workspace
  while the update runs (ask again); `503 DIFF_BUILD_BUSY` with `Retry-After`
  when the server is building another diff.
- **Who may update:** project write access and workspace write access (its
  creator or a project admin), with a write credential; agent tokens may. A
  read-only credential gets `403 TOKEN_SCOPE_INSUFFICIENT`; every other refusal
  is a `404`.
- **Audit:** each update that merged, fast-forwarded or stopped on a conflict
  is recorded as `workspace.updated`, with the heads before and after, the
  project tip, and the changes it evaluated again (or the clashing paths).

### Mint a Workspace Remote Credential
`POST /api/workspaces/{namespace}/{slug}/workspaces/{name}/remote-credential`

Returns the workspace's git remote and a short-lived `stratum_git_` credential
for it. Backs the MCP tool `stratum_workspace_remote`; see
[Pushing from a local checkout](/guides/mcp/#pushing-from-a-local-checkout).

```bash
curl -X POST https://stratum.example.com/api/workspaces/@acme/billing/workspaces/fix-retries/remote-credential \
  -H "Authorization: Bearer $STRATUM_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"expiresInMinutes": 30}'
# → 201 {"remote":"https://stratum.example.com/@acme/billing/workspaces/fix-retries.git",
#        "username":"stratum","token":"stratum_git_…","expiresAt":"…",
#        "credentialId":"tok_…","branches":["main","fix-retries"], …}
```

- **What it can do:** `git fetch` and `git push` on that one workspace, nothing
  else. It is refused on the project URL, on every other workspace, and on the
  whole API, `/mcp` included.
- **How long it lasts:** `expiresInMinutes`, 5 to 60, default 60. Never longer
  than the credential that minted it, and it stops working the moment that
  credential is revoked or expires (or, for the legacy key, is rotated or
  disabled; for an agent token, the agent is revoked). A credential minted
  before the current minting rules (before the org maximum token lifetime
  existed) is refused as expired on its next use; mint a new one.
- **Who may mint it:** a `read_write` API token, an `mcp:write` OAuth grant, an
  agent token, or the legacy key, held by someone who can push to the workspace
  (its creator or a project admin). A read-only credential gets `403
  TOKEN_SCOPE_INSUFFICIENT`; a browser session gets `403 TOKEN_REQUIRED`; every
  other refusal is a `404`.
- **Limits:** 20 live credentials per user (`409 TOKEN_LIMIT_REACHED`).
- **Audit:** each mint is recorded as `workspace_remote.credential_minted`, with
  the workspace, the expiry and the kind of credential that minted it. A refused
  use of an expired or revoked credential is recorded as `auth.failed` with
  method `workspace_git_token`. The secret itself is never logged or stored.

### Delete a Workspace
`DELETE /api/workspaces/{namespace}/{slug}/workspaces/{name}`

Deletes the workspace and its git repository. Backs the MCP tool
`stratum_delete_workspace`; see
[Deleting a workspace](/guides/mcp/#deleting-a-workspace).

```bash
curl -X DELETE https://stratum.example.com/api/workspaces/@acme/billing/workspaces/fix-retries \
  -H "Authorization: Bearer $STRATUM_TOKEN"
# → 200 {"deleted":true,"workspace":"fix-retries"}
# again → 200 {"deleted":false,"alreadyDeleted":true,"workspace":"fix-retries"}
```

- **Who may delete:** someone who can push to the workspace (its creator or a
  project admin), with a write credential; agent tokens may. A read-only
  credential gets `403 TOKEN_SCOPE_INSUFFICIENT`. A workspace the caller may not
  write is a `404`, and so is any workspace in a project the caller cannot
  write, whether or not it exists.
- **Idempotent:** for a writer of the project, a workspace that is already gone
  answers `200` with `deleted: false` and `alreadyDeleted: true`.
- **Open changes:** refused with `409 WORKSPACE_HAS_OPEN_CHANGE`, naming the
  change in `changeId`, while any change from the workspace is not merged,
  rejected or reverted. Nothing is deleted.
- **`503 WORKSPACE_DELETE_UNAVAILABLE`:** the open-change check could not run, or
  the repository could not be deleted; the workspace is kept. Retry after
  `Retry-After` seconds.
- **`500 WORKSPACE_DELETE_INCOMPLETE`:** the delete stopped partway and the
  workspace's record could not be put back; the repository is kept.
- **Opening a change at the same moment:** a change opened from the workspace
  while it is being deleted, by this endpoint or the nightly cleanup, is closed
  and refused with `409 WORKSPACE_DELETED`. If the change can't be closed, the
  answer is a 500 that names it, and the nightly cleanup closes it later.
- **Audit:** each delete is recorded as `workspace.deleted`, with the workspace's
  name and creation time. If that row cannot be written after the delete went
  through, the answer adds `auditRecorded: false`.

The older `DELETE /api/workspaces/{name}?projectId={id}` (used by
`stratum workspace delete`) applies the same rules, except that a workspace
that does not exist is a `404`.

## Changes API

A change is a reviewable, evaluation-gated proposal to move a project's default
branch. See the [OpenAPI specification](/reference/openapi/) for exact schemas, and
[Reviews and Comments](#reviews-and-comments-api) for the discussion layer on top of a change.

### List Changes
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

### Create Change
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

### Get Change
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

### Changes that edit the same files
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

### Review feedback on the pull request
`GET /api/changes/{id}/pr-feedback`

The reviews, line review comments and conversation comments on the GitHub pull
request the change was promoted to, read with the instance's GitHub App, so an
agent with no GitHub credential of its own can answer the review. Each item has
`newSincePromotion`, true when it came after the change was last promoted, and
bots are included with `author.bot` true. The bodies are other people's and
bots' words. Needs read access to the project; agent tokens may call it. A
change that was never promoted gets `404 NOT_PROMOTED`, and a project whose
repository the App cannot read gets `409 GITHUB_NOT_CONNECTED`. See the
[OpenAPI specification](/reference/openapi/) for the full shape.

### Import a pull request
`POST /api/changes/{id}/import`

Brings the commits of an `external` change's pull request into a workspace and
starts the change's evaluation. See
[Pull requests on the mirror](/guides/mirror-pull-requests/) for the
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
| `422` | `PR_TOO_MANY_COMMITS`, `PR_TOO_MANY_FILES`, `PR_TOO_LARGE` | Over a [limit](/guides/mirror-pull-requests/#limits) |
| `422` | `SUBMODULES_UNSUPPORTED`, `LFS_UNSUPPORTED` | The pull request adds a submodule or a Git LFS pointer |
| `422` | `PR_CONFLICTS`, `PR_UNRELATED_HISTORY`, `PR_EMPTY` | It cannot be joined to the default branch, or adds nothing to it |

A `422` other than the first is also stored on the change, as
`externalPullRequest.refusal`, until the pull request gets new commits.

### Update Change
`PATCH /api/changes/{id}`

Sets or clears the `title` and `description`. Send either or both; `null` or an
empty string clears a field, and a field left out is not touched. Needs write
access to the project. Agent tokens are accepted: the text is the author's
account of the change and no gate reads it. Returns `{ "change": … }`.

### Re-evaluate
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
[Re-running at the same commit](/guides/code-review/#re-running-at-the-same-commit-reuses-the-review).

When the change already has a finished AI review, the `llm` evaluator reviews
only the commits since that review and re-checks its open findings; every other
evaluator reads the whole change. The whole change is reviewed again after a
rebase or a merge from the default branch, on a re-run with no new commits
whose policy or model changed or that asked for `rereview=true`, and in the
other cases listed under
[Follow-up pushes](/guides/code-review/#follow-up-pushes-are-reviewed-as-their-new-commits).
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

### Reject
`POST /api/changes/{id}/reject`

Users only. Merged changes cannot be rejected.

### Merge
`POST /api/changes/{id}/merge`

Runs the full merge gate. Common refusals (see [Error codes](/reference/errors/) for
the full list and the response shapes):

| Code | Meaning |
|---|---|
| `MERGE_FROZEN` | A project admin has [frozen merges](#merge-freeze) on the project; refused even with `force`. The body carries `reason`, `frozenBy` and `frozenAt` |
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

### Merge a Batch
`POST /api/projects/{name}/changes/merge-batch`

Resolves and policy-gates every change, then merges the eligible ones onto the
project head with a **single push** (see
[ADR 004](https://github.com/stratum-eng/stratum/blob/main/docs/adr/004-high-frequency-agent-commits.md)). At most 80 changes per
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

While a project admin has [frozen merges](#merge-freeze), the whole
batch is refused with `409 MERGE_FROZEN`, with or without `force`, and nothing
is merged.

### Check runs

Per-job CI results a project's runner reports back to a change, asynchronously.
The policy block, the runner contract and the gate are described in
[Check runs](/guides/checks/); this is the HTTP surface.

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

#### List a change's check runs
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

#### Re-run a check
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

A [first-party CI](/guides/ci/) step is re-run as a whole job: every
step in it gets a new run, and the response carries the one for the check named
in the URL.

A [check from GitHub Actions](/guides/checks/#checks-from-github-actions-forge-mode)
is re-run by sending the evaluated revision to GitHub again: every check of the
`github_checks` entry gets a new run, filled from GitHub's newest results. For
a change that edits `.github/`, only a person signed in to Stratum (not a
scoped API token or an OAuth connection) sends it; otherwise the new runs are
`errored` with a summary that says so, and the answer is `502
CHECK_DISPATCH_FAILED`. Such a check has no callback: `POST /api/checks/{id}`
answers `401` for it whatever signs the report.

#### Read a CI step's log
`GET /api/changes/{id}/checks/{checkId}/log`

The output of one [first-party CI](/guides/ci/) step, as
`text/plain`. Needs read access to the project. This is the URL such a check's
`detailsUrl` holds. A running step's log grows between requests.

| Status | Code | Meaning |
|---|---|---|
| `404` | `NOT_FOUND` | No such change, or no such check run on it |
| `404` | `CHECK_HAS_NO_LOG` | The check was reported by a project's own runner; follow its `detailsUrl` instead |
| `404` | `CHECK_LOG_NOT_FOUND` | The executor has no log for this run: not started yet, or expired |
| `502` / `503` | `CI_EXECUTOR_UNAVAILABLE` | `502`: the executor could not be reached or refused the request. `503`: the instance has no executor, or it is misconfigured; the error message names the setting |

#### Report a check run (runner callback)
`POST /api/checks/{checkRunId}`

Called by the **runner**, not by an API client. It takes no bearer token and no
session: the request is authenticated by `X-Stratum-Signature: sha256=<hex>`,
the HMAC-SHA256 of the raw body under the project secret the policy's `checks`
entry names — or, for a [first-party CI](/guides/ci/) step, under the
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

### Promote to a GitHub PR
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
(see [GitHub App installations](#github-app-installations)), or an operator binding names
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
[connected their GitHub account](#connect-a-github-account), so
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

#### Changes waiting on you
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

#### Mark the PR ready for review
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

## Reviews and Comments API

Comment threads and human review verdicts on a change. See the
[Code Review user guide](/guides/code-review/) for the concepts, and
the [OpenAPI specification](/reference/openapi/) for exact schemas.

### Add a Comment
`POST /api/changes/{id}/comments`

Read access to the project is enough — users **and agents** may comment.
`body` max 20,000 chars.

```json
{ "body": "…", "file": "src/x.ts", "line": 214, "side": "new", "commitSha": "a1b2…" }
```

- `file` and `line` must be passed **together** to anchor the comment to a diff
  line. `line` is 1-based.
- `side` (`old` | `new`) and `commitSha` are accepted **only** alongside a
  `file`+`line` anchor.
- `parentCommentId` posts a reply into an existing thread. The parent must
  belong to the same change, replies inherit the thread's anchor (so anchor
  fields must be omitted), and a reply to a reply is flattened onto the thread
  root.

### List Comments
`GET /api/changes/{id}/comments`

### Resolve a Thread
`POST /api/changes/{id}/comments/{commentId}/resolve`

### Unresolve a Thread
`POST /api/changes/{id}/comments/{commentId}/unresolve`

Allowed for **project writers or the comment's author**. Only a thread *root*
can be resolved — resolving a reply is refused. Resolution is bookkeeping and
does not gate a merge.

### Submit a Review
`POST /api/changes/{id}/reviews`

**Users only** — agent tokens are refused, on every surface. Requires **write**
access to the project. Valid on changes in `open`, `evaluating`,
`needs_changes`, `accepted`, or `approved`.

While a change is `evaluating`, `approve` is refused with `409
EVALUATION_PENDING`. Until the evaluation pins the revision it judged, an
approval cannot be tied to the code the reviewer actually saw. `request_changes`
and `comment` are accepted but do not change the status; the evaluation's
verdict sets it — except that a `request_changes` made while it was pending
outranks a pass: the change lands on `needs_changes`, not `accepted`.

On an instance without an evaluation queue, `POST /changes/:id/evaluate` runs
the evaluation inline and the change keeps its status while it runs, so a
`request_changes` made meanwhile moves it to `needs_changes` at once. The same
rule holds there: when the evaluation then passes, its results are recorded and
the change stays `needs_changes`. A `request_changes` made before the
evaluation started does not hold a pass back.

An approval is recorded only if the change is still exactly as it was loaded —
same status, evaluation run, evaluated revision and base. If it moved in
between, nothing is recorded and the response is `409 EVALUATION_PENDING` (an
evaluation started) or `409 REVIEW_STALE` (anything else); reload and review
again.

**Approvals are made by a signed-in human.** `approve` requires a browser
session (or the legacy user key). A scoped API token or an OAuth grant — what
MCP clients and the CLI hold, and what agents are handed — gets
`403 SESSION_REQUIRED` with an `approveUrl` (the change page) instead. Those
credentials can still send `request_changes` and `comment`, which can only
block a merge.

```json
{ "verdict": "approve", "comment": "…" }
```

| `verdict` | Effect |
|---|---|
| `approve` | Change → `approved`; counts toward `requiredApprovals` |
| `request_changes` | Change → `needs_changes` |
| `comment` | Comment-only; status untouched |

A `comment` verdict **requires** a non-empty `comment` (else `400`). It never
counts toward required approvals, never blocks a merge, and never replaces an
existing `approve`/`request_changes` verdict by the same reviewer — a verdict
row is recorded only if that reviewer has none yet. Its text is written to the
change's discussion and emits `change.commented`.

The response carries `changeStatus`: the new status after an
`approve`/`request_changes`, or the unchanged status after a `comment`.

The **change author's own approval never counts** toward `requiredApprovals`;
for an agent-created change the excluded author is the agent's owning user.

### List Reviews
`GET /api/changes/{id}/reviews`

### Report an agent review (CI executor callback)
`POST /api/agent-reviews/{id}`

Called by the instance's CI executor when an [agent review](/guides/code-review/#the-agent-reviewer-advisory)
ends, not by API clients. There is no bearer token: the request is
authenticated by `X-Stratum-Signature`, `sha256=` followed by the hex
HMAC-SHA256 of the raw body under `CI_EXECUTOR_SECRET`.

```json
{
  "reviewId": "arv_…",
  "attemptId": "…",
  "changeId": "chg_…",
  "headSha": "…",
  "status": "passed",
  "sequence": 1,
  "summary": "Reviewed: 1 finding.",
  "findings": [
    { "file": "src/a.ts", "line": 12, "endLine": 14, "severity": "major", "summary": "…" }
  ],
  "usage": { "requests": 21, "inputTokens": 466000, "cachedInputTokens": 420000, "outputTokens": 4000 }
}
```

- `401 INVALID_SIGNATURE` — missing or wrong signature. Checked before the
  review is looked up, so it does not reveal which ids exist.
- `400 INVALID_REPORT` — signed, but malformed (including a `usage` without all
  four counts as non-negative integers, or with more `cachedInputTokens` than
  `inputTokens`), no `attemptId`, `reviewId` is not the id in the URL, or the
  body names another change or revision.
- `409 REVIEW_NOT_WAITING` — no review with this id is waiting for a report: it
  already finished or was never dispatched, or the report's `attemptId` is not
  the review's current dispatch (a late report from an earlier hand-off).
  Not retryable.

`attemptId` is the id Stratum sent in the dispatch. A review whose hand-off was
uncertain can be dispatched again once its claim lapses, possibly with another
model; only the report naming the latest dispatch is applied, so a late one
cannot finish the review or be priced at the other attempt's model.

A report is accepted while the review is `pending` (recorded, and possibly
handed to the executor but not yet marked dispatched) or `dispatched`. The
first report to commit wins: the cost, priced from `usage`, is recorded against
the instance's AI review budgets whatever the status, in the same write that
finishes the review. Any later report for that review, a retry included, gets
`409 REVIEW_NOT_WAITING` and records no spend. `sequence` counts the executor's
reports for the job but does not order them. Only a `passed` review's findings
are posted, and only while the change is still on the reviewed revision and the
pull request's head, read from GitHub just before posting, is that revision.

## Issues API

Issues are numbered per project and addressed by that number. See the
[Issues user guide](/guides/issues/) for the concepts, and the
[OpenAPI specification](/reference/openapi/) for exact schemas.

### Open an Issue
`POST /api/projects/{namespace}/{slug}/issues`

Read access is enough to open an issue. Also accepts form-encoded bodies,
which redirect on success instead of returning JSON.

```json
{ "title": "…", "body": "…", "linkedChangeId": "chg_123", "labels": ["bug"] }
```

`title` max 200 chars, `body` max 20,000. `linkedChangeId` must reference a
change in the same project. `labels` (JSON bodies only; max 20, 50 chars each)
is labelling, so it needs what `PATCH` needs: a user identity with **write**
access. Anyone else passing a non-empty `labels` gets `403` and no issue is
created; without it, read access is still enough. The reply's `issue` carries
`labels`, empty when none were set. `409 TARGET_DELETING` if the project is
being deleted.

### List Issues
`GET /api/projects/{namespace}/{slug}/issues`

Anonymous on public projects. Query parameters, all combinable:

| Parameter | Meaning |
|---|---|
| `status` | `open` or `closed` |
| `label` | Issues carrying this exact label |
| `assignee` | Issues assigned to this user id |
| `q` | Case-insensitive substring over title + body, max 200 chars (`%` and `_` are literal) |
| `limit` | Default 100, max 500 |
| `offset` | Rows to skip |
| `fields` | `full` (the default) returns every field of each issue, body included; `summary` returns only `number`, `title`, `status`, `labels`, `assignee`, `linkedChangeId`, `createdAt`, `updatedAt` and `excerpt`, the first 160 characters of the body on one line |

Ordered newest-first by issue number. The reply carries `hasMore`, true when
more issues match past this page, and `nextOffset`, the `offset` that fetches
the next page (`null` when there is none):

```json
{ "issues": [ ... ], "hasMore": true, "nextOffset": 100 }
```

Use `fields=summary` to scan many issues and the detail endpoint below to read
one in full; with the default, a long backlog can run to hundreds of kilobytes.

### Get an Issue
`GET /api/projects/{namespace}/{slug}/issues/{number}`

### Update an Issue
`PATCH /api/projects/{namespace}/{slug}/issues/{number}`

Requires **write** access **and a user identity** — an agent token is refused
with `401`. This is the editing and labelling path, so an agent can open an
issue and comment on it but cannot retitle, reassign, relabel, or close one.
Only the fields present in the body are written.

```json
{ "title": "…", "body": "…", "status": "closed",
  "assignee": "usr_abc", "labels": ["bug"], "linkedChangeId": null }
```

`labels` replaces the entire set (max 20 per issue, 50 chars each).
`assignee` and `linkedChangeId` accept `null` to clear.

### Close an Issue
`POST /api/projects/{namespace}/{slug}/issues/{number}/close`

Requires **write** access and a user identity. No body. Despite the name it is
a **toggle**: it flips an open issue closed and a closed issue back open, and
answers with a `302` redirect (it backs the UI button). For an idempotent close
from a script, use `PATCH {"status": "closed"}` instead.

Issues linked to a change also close **automatically** when that change merges,
attributed to `system`.

### Add a Comment
`POST /api/projects/{namespace}/{slug}/issues/{number}/comments`

Read access is enough. `body` max 20,000 chars.

### List Comments
`GET /api/projects/{namespace}/{slug}/issues/{number}/comments`

Paginated with `limit` (default 100, max 500) and `offset`.

### Import Issues from GitHub
`POST /api/projects/{namespace}/{slug}/issues/import/github`

Project admin, user identity. Queues a background import of the project's GitHub
source repository's issues (pull requests skipped) and answers `202` with
`{ "run": … }`. Idempotent: re-running updates previously imported issues and
comments instead of duplicating them. Form posts redirect to the settings page.

| Status | Code | Meaning |
|---|---|---|
| `400` | `no-source` | The project has no GitHub source |
| `403` | `private` | The GitHub repository is private |
| `403` | `not-authorized` | No GitHub credential may act for the project's owner (no linked App installation and no operator binding) |
| `409` | `active` | An import is already queued or running |
| `409` | `incomplete` | The project's code import has not completed |
| `409` | `deleting` | The project is being deleted |
| `502` | `github` | GitHub could not be reached to check the repository |
| `503` | `not-configured` | No GitHub credential is available on the instance |
| `503` | `failed` | The run could not be created or queued; nothing was imported |

`GET` on the same path returns `{ "run": … }` for the latest run, or
`{ "run": null }`. Imported issues and comments carry `externalUrl` (the GitHub
original) and, when the author has no linked Stratum account, `externalAuthor`
(their GitHub login). See the
[user guide](/guides/issues/#importing-issues-from-github).

## Deployments and Deploy Secrets API

Post-merge deployments and the encrypted per-project secret store that feeds
the static targets. See the [Deployments user guide](/guides/deployments/)
for the concepts — the `deploys:` policy block and its three targets, deploy
pipelines (the `deploy:` section of `.stratum/ci.yaml`), limits, and what each
status means — and the [OpenAPI specification](/reference/openapi/) for exact schemas.

Two authorization rules here are stricter than the usual project read/write
split:

- **Every secret route refuses agent identities**, even when the agent's owner
  is a project admin. Deploy credentials are the one thing an agent token is
  never trusted with.
- **`logTail` and `reason` are served to project writers only.** `logTail`
  carries a redacted provider payload, and redaction is literal-substring
  matching. `reason` can hold raw failure text, including the names of missing
  project secrets. A reader still sees each deployment's `status`.

No route on either router returns a secret value. There is no read path for a
stored secret anywhere in the API.

### An agent token gets `403` from a secret route and `401` from approve

Both routes refuse an agent identity, but with different status codes, and the
difference is deliberate rather than an inconsistency to be normalized away:

| Caller | Secret routes | `POST /api/deployments/{id}/approve` |
|---|---|---|
| Anonymous / no credential | `401` | `401` |
| Agent token (`stratum_agent_…`) | `403 Agent credentials cannot manage deploy secrets` | `401 Only authenticated users can approve a deployment` |
| User without the required access | `403` if they can see the project, otherwise `404` | `403 Project access denied` |

A secret route checks `agentId` **first**, so an agent is a recognized principal
being told what it may not do — "we know exactly who you are, and this is not
yours": `403`. Approve checks only for a `userId`, which an agent token never
sets, so an agent falls into the same branch as an unauthenticated caller —
"we do not know who you are *as a user*": `401`. Neither code is retryable with
the same credential; both mean "use a user identity".

### Deploy secrets

#### List secret names
`GET /api/projects/{namespace}/{slug}/secrets`

Requires **project admin** and a non-agent identity: `403` for an agent token
(and for a user who can see the project but is not an admin), the same `404`
as a missing project for a user who can't see it, and `401` for a caller with
no user identity at all. Returns names and metadata only:

```json
{ "secrets": [
  { "name": "CLOUDFLARE_API_TOKEN", "createdBy": "usr_abc", "updatedBy": "usr_abc",
    "createdAt": "2026-09-01T10:00:00.000Z", "updatedAt": "2026-09-01T10:00:00.000Z" }
] }
```

#### Create or replace a secret
`PUT /api/projects/{namespace}/{slug}/secrets/{name}`

```json
{ "value": "…" }
```

`name` must match `^[A-Z][A-Z0-9_]{0,63}$`; `value` is capped at 4096 bytes.
Writing an existing name replaces it. Audited as `secret.written`.

Answers `500 DEPLOY_SECRET_KEY_MISSING` when the instance has no
`DEPLOY_SECRET_KEY` configured — secrets cannot be encrypted without it.

#### Create or replace a secret (form-friendly)
`POST /api/projects/{namespace}/{slug}/secrets`

The browser's way in to the PUT above, which an HTML form cannot issue. Takes
`name` and `value` in the body and runs the same authorization gate. A
form-encoded caller is redirected back to the project settings page with a
fixed error code in the query string; a JSON caller gets JSON.

#### Delete a secret
`DELETE /api/projects/{namespace}/{slug}/secrets/{name}`

`404` if the project has no such name. Audited as `secret.deleted`.

#### Delete a secret (form-friendly)
`POST /api/projects/{namespace}/{slug}/secrets/{name}/delete`

Browsers cannot issue DELETE. Same gate; a form caller lands back on the
settings page, including when the name was already gone.

### Deployments

#### List deployments
`GET /api/projects/{namespace}/{slug}/deployments`

Readable by anyone who can read the project (anonymously, for a public
project). Newest first.

| Parameter | Meaning |
|---|---|
| `name` | Only deployments for this `deploys:` entry or pipeline environment name |
| `status` | One of `pending_approval`, `queued`, `running`, `succeeded`, `failed`, `superseded`, `skipped` |
| `limit` | Default 50, max 200 |
| `offset` | Rows to skip |

`logTail`, `reason` and `leaseExpiresAt` are present only when the caller can
write to the project.

Each deployment carries `target` — a static target's name, or `pipeline` for
one run by the CI executor — and, when set, `version` (what it put live) and
`rollbackOf` (the deployment a rollback put back).

#### Get a deployment
`GET /api/deployments/{id}`

The URL carries no project; the row's own project is what gets authorized. A
deployment in a project the caller cannot read answers `404`, not `403`, so an
id cannot be confirmed by probing.

#### Approve a deployment
`POST /api/deployments/{id}/approve`

Releases a `pending_approval` deployment: the row moves to `queued` and is
enqueued. Requires project **write** access and a **user** identity — an agent
token is refused. This is the same guarantee (and the same limitation) as a
human review verdict: a user's scoped API token and MCP OAuth grants are
accepted, so it means "not an agent", not "a human at a keyboard".

- `401` — no `userId` on the request. This covers both an anonymous caller and
  an agent token, because an agent token sets `agentId` and never `userId`;
  unlike the secret routes, this check does not look at `agentId` at all. See
  [the note above](#an-agent-token-gets-403-from-a-secret-route-and-401-from-approve).
- `403` — a user identity that cannot write to the deployment's project.
- `409 DEPLOYMENT_NOT_PENDING` — the row already left `pending_approval`
  (a second approver lands here rather than deploying the commit twice).
- `503 DEPLOY_QUEUE_UNAVAILABLE` — the instance has no `DEPLOY_QUEUE` binding.
  Checked *before* the status flip, since approval is not repeatable.

**A failed enqueue is not an error.** If the queue send is rejected after the
row has moved to `queued`, the request is written to the event outbox and the
call still succeeds — the five-minute sweep starts it. This is deliberate: the
row is already `queued`, so `approve` would refuse a second attempt and
`retry` only accepts terminal rows, which made the old "try again" advice
impossible to act on. A `500` now means the outbox write failed too, i.e.
nothing durable was recorded.

Audited as `deployment.approved`. A form-encoded caller gets a `302` back to
the deployment page.

#### Retry a deployment
`POST /api/deployments/{id}/retry`

Creates a **new attempt row** for the same commit with `attempt` incremented,
and enqueues it. Requires project write access; unlike approve, an agent
identity is accepted. Answers `201` with the new row.

- `409 DEPLOYMENT_NOT_RETRYABLE` — the deployment is not in a terminal status.
  A `pending_approval` row in particular cannot be retried, because the retry
  row would start `queued` and route around the approval gate.
- `409 DEPLOYMENT_RETRY_EXISTS` — someone else already created this attempt.
- `503 DEPLOY_QUEUE_UNAVAILABLE` — as above.

A failed enqueue is recorded to the outbox and still answers `201`, for the
same reason as approve: the new attempt row already exists and is `queued`, so
a repeat call would only collide with the unique index on
`(project, name, commit, attempt)`.

The originating change id is carried onto the retry, so the "was this change
reverted?" check still applies to it. Audited as `deployment.retried`.

**A retry is not a way round a pipeline environment's approval gate.** For a
deployment with `target: pipeline`, a user's retry is created `queued` with
that user as `approvedBy`. An agent's retry carries no approval: where the
retried deployment was itself approved, the retry is created at
`pending_approval` and is not enqueued; otherwise it is created `queued`, and
is moved to `pending_approval` when it is about to run if its environment has
`requiresApproval: true`. Either way it answers `201`, and the row waits for a
user to approve it. The environment's setting is read from the pipeline at the
commit being retried. Static targets are unchanged.

#### Roll back to a deployment
`POST /api/deployments/{id}/rollback`

Creates a **new** deployment of the same name and commit as `{id}`, with
`rollbackOf` set, and enqueues it. Answers `201` with the new row. `{id}` must
be `succeeded`.

> A rollback redeploys an earlier version. **It does not undo a database
> migration**: migrations are forward-only, and the earlier version runs
> against the schema as it is now.

Requires project **write** access and a **user** identity, exactly as approve
does; the caller becomes the new row's `approvedBy`, so it does not then wait
for approval.

- `401` — no `userId` on the request (anonymous, or an agent token).
- `403` — a user who cannot write to the deployment's project.
- `409 DEPLOYMENT_NOT_ROLLBACKABLE` — `{id}` is not `succeeded`.
- `409 DEPLOYMENT_RETRY_EXISTS` — another retry or rollback took the attempt
  number at the same moment. Try again.
- `503 DEPLOY_QUEUE_UNAVAILABLE` — as above.

The rollback is an ordinary deployment from there on: it waits for the
environment, supersedes deployments of it that are still `queued` or
`pending_approval`, and never promotes to a later environment. Audited as
`deployment.rolled_back`, with the environment, commit, `rollbackOf` and
version.

A form-encoded caller must send `confirm=yes`. Without it the answer is a `302`
to the confirmation page (`/{namespace}/{slug}/deployments/{id}/rollback`) and
nothing happens; with it, a `302` to the new deployment. JSON callers send no
confirmation.

#### Read a pipeline deployment's log
`GET /api/deployments/{id}/log`

The full output of every step the deployment has run, in order, as
`text/plain`. Project **writers** only. Available while the job runs and
afterwards.

- `404 LOG_NOT_AVAILABLE` — not a pipeline deployment (a static target has only
  `logTail`).
- `404 LOG_NOT_FOUND` — nothing has been stored yet.
- `503 CI_EXECUTOR_UNAVAILABLE` — the instance has no CI executor, or it could
  not be reached.

#### Report a deployment (CI executor callback)
`POST /api/deploy-reports/{id}`

Called by the instance's CI executor when a pipeline deployment's job ends, not
by API clients. There is no bearer token: the request is authenticated by
`X-Stratum-Signature`, `sha256=` followed by the hex HMAC-SHA256 of the raw
body under `CI_EXECUTOR_SECRET`.

```json
{
  "deploymentId": "dep_…",
  "commitSha": "…",
  "environment": "staging",
  "status": "succeeded",
  "steps": [{ "name": "migrate", "status": "passed" }, { "name": "deploy", "status": "passed" }],
  "version": "0f1e2d3c-…",
  "url": "https://my-app-staging.example.workers.dev",
  "logTail": "…"
}
```

- `401 INVALID_SIGNATURE` — missing or wrong signature. Checked before the
  deployment is looked up, so it does not reveal which ids exist.
- `400 INVALID_REPORT` — signed, but malformed, or `deploymentId` is not the id
  in the URL.
- `409 DEPLOYMENT_NOT_RUNNING` — no running pipeline deployment with this id
  for this commit: it already finished, was given up on, or was never
  dispatched. Not retryable.

`version` is stored only for a `succeeded` deployment and only if it is a short
label; `url` only if it is an `https` URL.

### Events

Deployments emit `deployment.requested`, `deployment.succeeded` and
`deployment.failed` onto the project's event stream; all three are subscribable
from a project webhook.

## Agents API

An agent is a non-human contributor registered by a user. It authenticates with
an agent token and inherits its owner's project access. See
[Authentication](/reference/authentication/) for how agent tokens differ from a user's
scoped API tokens.

### List Agents
`GET /api/agents`

### Create Agent
`POST /api/agents`

Returns the new agent alongside its token as `token` — the **only** time the
plaintext is ever returned. Neither `GET /api/agents` nor `GET /api/agents/{id}`
includes it, and there is no way to re-read it; a lost token means deleting the
agent and registering a new one.

Agent tokens **do not expire** and are not scoped. The only way to revoke one is
to delete the agent.

This route therefore requires a browser session or the legacy API key. A scoped
API token or an OAuth grant is refused with `403 SESSION_REQUIRED`: otherwise
revoking that credential would leave behind an agent token it minted. (A
read-only one never reaches that check; the scope check refuses it first with
`403 TOKEN_SCOPE_INSUFFICIENT`.)

### Get Agent
`GET /api/agents/{id}`

### Delete Agent
`DELETE /api/agents/{id}`

Deletes the agent row, which is what revokes its token — **the only revocation
path for a credential that never expires.** Requires the owning user's identity:
`401` without a user identity (an agent token sets `agentId` and never `userId`,
so an agent cannot delete itself or any sibling), `403` for a user who is not
the owner, `404` for an unknown id. Audited as `agent.revoked`.

Deleting the owning user's account revokes their agents too, as part of the
account cascade ([Delete Account](#delete-account)).

## Users API

Token management is covered in full — scopes, expiry, limits, and the legacy
credential — in [Authentication](/reference/authentication/).

### Get Current User
`GET /api/users/me`

Returns the authenticated user's profile, with `"actingAs": "user"`: `id`,
`email`, `username` (the caller's personal namespace is `@username`) and
`createdAt`.

```json
{ "id": "usr_…", "email": "alice@example.com", "username": "alice", "createdAt": "…", "actingAs": "user" }
```

An MCP OAuth grant [bound to an agent](/reference/authentication/#oauth-grants) gets
the agent and the owner it acts for instead. The owner's email is not included:

```json
{
  "actingAs": "agent",
  "agent": { "id": "agt_…", "name": "Claude Code on my-laptop" },
  "owner": { "id": "usr_…", "username": "alice" }
}
```

A bare agent token (`stratum_agent_…`) gets `401`.

Both answers carry `credential`: the credential the request was made with, so
a script can tell before long work whether it will outlast it (the cutover
preflight reads it, SI-448). It describes only the calling credential, never
its secret, hash or id, and the account's other tokens are not listed:

| `kind` | Also has |
|---|---|
| `api_token` | `scope` (`read` or `read_write`), `expiresAt` (null for a token that never expires), `binding` (`unbound`, `project` or `org`) |
| `legacy_key` | `scope: read_write`, `expiresAt: null` (the legacy key never expires) |
| `oauth_grant` | `scope` |
| `session` | nothing more |

```json
{ "id": "usr_…", "username": "alice", "actingAs": "user",
  "credential": { "kind": "api_token", "scope": "read_write", "expiresAt": "2027-01-30T15:00:00.000Z", "binding": "unbound" } }
```

### Get Current Usage

`GET /api/users/me/usage`

The caller's metered usage against their plan for the current billing period:
each meter's consumption and limit, the rate ceilings, the period, and when it
resets. A limit of `-1` is unlimited and `0` is a plan that forbids that meter
outright, so a client renders words rather than computing a percentage against
either.

Read-only, and deliberately the **only** billing surface a token can reach:
there is no endpoint here to raise a limit, buy capacity, or attach a payment
method. An **agent token** reports its owner's allowance, because that is the
account its evaluations are charged to.

Figures cover platform-billed usage only. Spend on a project's own provider key
(BYOK) is reported separately and never counted against an allowance. On an
instance with no billing service configured — every self-hosted deployment —
`metered` is `false` and every limit is unlimited.

### API tokens

Listing, creating, revoking, and disabling the legacy token accept the
**browser session cookie only**. An API token calling those gets
`403 SESSION_REQUIRED`, whatever its scope — a token that could mint or revoke
tokens would make revocation meaningless. `rotate-token` is the exception and
has its own rule, described with it below.

#### List Tokens
`GET /api/users/me/tokens`

Shows each token's name, scope, expiry, `lastUsedAt`, and non-secret prefix,
and — for a token bound to a project or organization — a `binding` object
(`kind`, the target's id, and a readable `label` such as `@alice/web`). An
account-wide token has no `binding`. The plaintext is never listed again.

#### Create Token
`POST /api/users/me/tokens`

```json
{ "name": "buildkite", "scope": "read", "expiresInDays": 90 }
```

`scope` is `read` (default) or `read_write`. `expiresInDays` is 1–365; omit for
a token that never expires. The plaintext is returned **exactly once**, by this
call, with `Cache-Control: no-store`. `409 TOKEN_LIMIT_REACHED` past 20 active
tokens.

To limit the token to one project or one organization's projects, add **one**
of:

```json
{ "name": "deploy-bot", "scope": "read_write", "project": "@alice/web" }
{ "name": "acme-ci", "scope": "read", "org": "acme" }
```

To let the token delete your account (see [Delete Account](#delete-account)),
add `"canDeleteAccount": true`. It is off unless you ask for it, and only an
account-wide `read_write` token can carry it: with any other scope, or with
`project` or `org`, the request is a `400`. A token that has it lists
`"canDeleteAccount": true`.

You must be able to read the project, or be a member of the organization;
otherwise `404`, exactly as for one that does not exist. Both at once is a
`400`. A bound token is refused (`403 TOKEN_BINDING_EXCLUDES_ROUTE`) on every
endpoint outside the project surfaces — see
[Project and organization binding](/reference/authentication/#project-and-organization-binding).

#### Revoke Token
`DELETE /api/users/me/tokens/{id}`

Revoked rows are kept, so the audit trail survives revocation, and they do not
count toward the 20-token limit.

#### Disable the Legacy Token
`POST /api/users/me/legacy-token/disable`

Permanently disables the single unnamed credential every account carries on its
user row (minted at signup; revealed only by `rotate-token`). Named tokens are
unaffected. **Cannot be undone** — move anything still using it onto a named
token first.

#### Rotate the Legacy Token
`POST /api/users/me/rotate-token`

Accepts a browser session **or the legacy credential itself**, but refuses a
**scoped** token with `SESSION_REQUIRED`. The key it mints never expires and
cannot be revoked individually, so letting a scoped token rotate it would mean
revoking that token contained nothing — it could have issued itself a permanent
replacement on the way out.

### Passkeys

Passkeys (WebAuthn) are the second factor of browser sign-in. See
[Passkeys and two-factor sign-in](/guides/passkeys/). Every endpoint
below accepts the **browser session cookie only** (`403 SESSION_REQUIRED` for a
token). Registering, removing, and regenerating recovery codes also need a
session from the last 15 minutes that used the account's existing passkey, if it
has one. Otherwise they return `403 REAUTHENTICATION_REQUIRED`.

- `GET /api/users/me/passkeys` — the passkeys (name, created, last used) and
  `recoveryCodesRemaining`
- `POST /api/users/me/passkeys/registration/options` — WebAuthn creation options
  for `navigator.credentials.create()`; the challenge is single-use and expires
  after 5 minutes
- `POST /api/users/me/passkeys/registration/verify` —
  `{ "name": "Laptop", "response": <RegistrationResponseJSON> }`; on the first
  passkey the `201` also carries ten one-time `recoveryCodes`, shown once
- `PATCH /api/users/me/passkeys/{id}` — `{ "name": "…" }`
- `DELETE /api/users/me/passkeys/{id}` — removing the last passkey also deletes
  the recovery codes
- `POST /api/users/me/passkeys/recovery-codes` — replace the recovery codes

### Download Your Data
`GET /api/me/export`

One JSON file with what Stratum holds about the caller's account, served with
`Content-Disposition: attachment` and `Cache-Control: no-store`: the account,
sign-in identities, sessions and passkeys (metadata only), recovery code
counts, API tokens, agent tokens and connected applications (names, scopes and
dates, never a token value or hash), the connected GitHub login, the change
email settings, orgs and
teams with roles, owned projects, changes and issues the caller opened, Useful
and Wrong marks on AI review findings, and audit entries where the caller is
the actor (action, subject and time; the detail is left out).

Each list section is `{ "items": [...], "truncated": false }`, newest first,
with at most 5,000 items; `truncated` is `true` when there were more (a
`projects` section past the cap holds the first 5,000 projects by name, newest
first, since project records are listed by name). Three
sections are single objects instead: `recoveryCodes` is `{ "total", "unused" }`,
`githubConnection` is `{ "githubLogin", "connectedAt" }` or `null`, and
`changeNotifications` is `{ "reviewBlocking", "merged", "updatedAt" }` or `null`
(never saved: both off; `updatedAt` is `null` for settings saved before they
moved to the database). Agent
tokens carry name, model, description and creation date (they have no scope or
last-used time of their own).

A browser **session only**: an API token, agent token or OAuth grant gets `403`
with `"code": "SESSION_REQUIRED"`, and a request the browser marks as coming
from another site gets `403` with `"code": "CSRF"`. One export per account per
hour; another within the hour gets `429` with `"code": "EXPORT_RATE_LIMITED"`
and a `Retry-After` header. Settings → Privacy links here.

### Delete Account
`DELETE /api/users/me`

GDPR-grade account erasure. Deletes the caller's account and **all** owned
projects, revokes all tokens/sessions (and the user's agents), deletes the
GitHub authorization stored for a
[connected GitHub account](#connect-a-github-account) and asks
GitHub to revoke it, and **anonymizes**
the user's contributions to *other* people's projects (author set to a
`deleted-user` tombstone — the contribution stays, the identity is removed).
Audit log entries are kept, with the account's id and email replaced by
`deleted-user` where they are the actor, the subject, or a complete string value
in the entry's detail. An id or email inside longer free text is not rewritten,
and neither are usernames.
Only a browser session, or a named API token created with
`"canDeleteAccount": true` (see [Create Token](#create-token)), may delete the
account. Any other credential gets `403` with the code
`ACCOUNT_DELETE_NEEDS_SESSION` and a `confirmUrl` (`/settings#danger`) where you
can confirm the deletion in the browser, and nothing changes. That includes a
`read_write` token without the permission, the legacy key, an agent token, an
OAuth grant and a SCIM token. A `read` token never reaches this check: like any
write, the request is refused first with `403 TOKEN_SCOPE_INSUFFICIENT`.

Requires confirmation with the caller's own username:

```json
{ "confirm": "<your-username>" }
```

Setting deletion **immediately invalidates the caller's credentials** (subsequent
requests return `401`). Returns `202 Accepted` with
`{ "status": "deleting", "jobId": "del_…" }`; the cascade runs asynchronously and
always completes (org sole-ownership is auto-resolved, never blocking erasure). A
mismatched `confirm` returns `400`.

## Organizations API

### List Organizations
`GET /api/orgs`

### Get Organization
`GET /api/orgs/:slug`

Members only (anyone else gets `404`). `ipAllowlist` is included only for the
org's admins and owner; `GET /api/orgs` leaves it out for everyone.

### Create Organization
`POST /api/orgs`

The caller becomes the org's owner and an admin member in the same write; if
that write fails, no org is created.

### SSO Connection (org admins/owner)

- `PUT /api/orgs/:slug/sso` — create or replace the org's OIDC connection
- `GET /api/orgs/:slug/sso` — read the connection (secrets redacted)
- `DELETE /api/orgs/:slug/sso` — delete the connection
- `POST /api/orgs/:slug/sso/verify-domains` — verify email domains via DNS TXT
- `POST /api/orgs/:slug/sso/enable` — enable (requires verified domains)
- `POST /api/orgs/:slug/sso/disable` — disable
- `POST /api/orgs/:slug/sso/scim-token` — rotate the SCIM bearer token

See the [OpenAPI specification](/reference/openapi/) for full request/response
shapes, and [Authentication](/reference/authentication/) for the SCIM token class.

### Security policy

- `GET /api/orgs/:slug/security` — read the policy (any member). For an admin
  or the owner, the response also carries `secondFactorImpact`, and
  `tokenLifetimeImpact` while a maximum token lifetime is set.
- `PUT /api/orgs/:slug/security` — `{ "requireSecondFactor": true }` (admins/owner).
  Each field (`requireSecondFactor`, `ipAllowlist`, `maxTokenLifetimeDays`,
  `requireSsoForVerifiedDomains`) may be sent alone.

With `requireSecondFactor` on, a member's browser session reaches this org's
projects, `/api/orgs/:slug/` endpoints and the org's pages under
`/orgs/:slug/` only if it passed a passkey or recovery-code check, or
signed in through this org's own SSO. Otherwise those requests return
`403 SECOND_FACTOR_REQUIRED`. Two requests stay open to every member's
session: reading the policy (`GET /api/orgs/:slug/security`) and leaving the
org. The policy never affects members' personal
projects, other orgs, or account settings. See
[Passkeys and two-factor sign-in](/guides/passkeys/). Turning it on
returns `409 ADMIN_SECOND_FACTOR_REQUIRED` until you have a passkey yourself.
API tokens, the legacy key, agent tokens, OAuth grants and workspace remote
credentials are held to the same policy when they are **used**, by how the
session that created them had signed in. Each credential records that. One
created from a session with a second factor meets every org's policy; one
created from a session that signed in through this org's SSO meets this org's;
any other, including every credential created before this was recorded, meets
none. A credential that does not meet the policy gets
`403 SECOND_FACTOR_REQUIRED` on this org's projects (including git clone and
push) and `/api/orgs/:slug/` endpoints, and keeps all of its other access.
Creating it again from a session that meets the policy restores access. See
[Using credentials](/guides/passkeys/#using-credentials).

`secondFactorImpact` counts the members' live credentials the policy refuses:
`{ members, apiTokens, agents, oauthGrants, accountKeys }`. Read it before
turning the policy on. `accountKeys` is an upper bound, because a disabled
legacy key cannot be told from a live one.

The policy also applies when a credential is created: a session that has not
met it cannot mint an unbound API token, a token bound to this org or its
projects, an agent token, a rotated legacy key, or an OAuth grant (MCP/CLI
consent). Those requests return `403 SECOND_FACTOR_REQUIRED`. Tokens bound to
other targets are unaffected. See
[Creating credentials](/guides/passkeys/#creating-credentials).

#### IP allowlist

- `PUT /api/orgs/:slug/security` — `{ "ipAllowlist": ["203.0.113.0/24", "2001:db8::/32"] }`
  (admins/owner). `[]` removes the restriction.

When the list is non-empty, requests from outside it cannot use the access the
org grants. This covers its projects (including git clone and push), its
`/api/orgs/:slug/` endpoints, and creating projects in it. Every credential is
covered: sessions, API tokens, agent tokens, and OAuth grants. Those requests
return `403 IP_NOT_ALLOWED`, with `org` and the `ip` Stratum saw. A caller who is
not a member gets the usual `404` instead. Anonymous reads of public projects,
the SSO sign-in flow, SCIM, and leaving the org are not restricted. The client
address comes from `CF-Connecting-IP` only, and a request without it is refused.

Entries are IPv4 or IPv6 addresses or CIDR ranges, at most 100. They are returned
in canonical form. Saving a list that excludes your own current address returns
`409 IP_ALLOWLIST_SELF_LOCKOUT`; add `"allowSelfLockout": true` to save it
anyway. Changes are audited as `org.ip_allowlist_changed`. Refusals are audited
as `org.ip_access_denied`, at most once per member per org every 10 minutes. See
[Organization IP allowlists](/guides/org-ip-allowlist/).

#### Maximum API token lifetime

- `PUT /api/orgs/:slug/security` — `{ "maxTokenLifetimeDays": 90 }`
  (admins/owner). One of `30`, `90`, `365`, or `null` (or `"off"`) for no
  limit; anything else is `400`. Stored in KV; a change writes one
  `org.token_lifetime_changed` audit entry.

With a limit set, every API token that can reach the org must expire within
that many days of its creation. Creating a token bound to the org or one of its
projects without such an expiry returns `400 TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT`,
or `503` with the same code and `maxTokenLifetimeDays: null` when the limit
could not be read (no token is created).
An existing token that breaks the limit, account-wide or bound, is refused on
the org's projects (including git clone and push and MCP) and
`/api/orgs/:slug/` endpoints with `403 TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT`,
carrying `org` and `maxTokenLifetimeDays`. Reading the security policy and
leaving the org stay open. A non-member gets the usual `404`. The token keeps
its access everywhere else. OAuth grants, sessions, agent tokens and the legacy
key are not affected.

`tokenLifetimeImpact` counts the members' live API tokens that reach the org and
break the limit: `{ apiTokens, members }`. If more than 10,000 tokens reach the
org, only the oldest 10,000 are checked and `truncated: true` is added: the real
numbers are then at least these, even when they are `0`. Counts only, never
names. See
[Organization API token lifetime](/guides/org-token-lifetime/).

#### Require single sign-on for verified domains

- `PUT /api/orgs/:slug/security` — `{ "requireSsoForVerifiedDomains": true }`
  (admins/owner). A boolean; anything else is `400`. Turning it on needs the
  org's OIDC connection to be enabled with verified domains, otherwise
  `409 SSO_CONNECTION_NOT_ACTIVE` with `connection` set to `none`,
  `unverified` or `disabled`; and it needs the org's **owner** (not the admin
  asking) to have a passkey, otherwise `409 SSO_OWNER_SECOND_FACTOR_REQUIRED`,
  because the owner's break-glass sign-in asks for it. Saving it on again is
  refused the same way while the owner has none, though a requirement already
  on is never turned off for it. A refusal saves nothing in the request.
  Stored in KV, bound to the connection as it is at that moment; a change
  writes one `org.sso_required_changed` audit entry with the old and new
  value. The setting is written before any other field in the same request,
  so a `409` or `500` from it means nothing else was saved either.
- `"revokeExistingCredentials": true`, sent with
  `"requireSsoForVerifiedDomains": true` (alone it is `400`), also revokes
  the credentials that members on the verified domains made before, once
  everything else is saved (see below). The answer then carries
  `ssoCredentialRevocation`. Without it nothing is revoked, and the answer
  carries `ssoCredentialImpact`: what is left.
- `POST /api/orgs/:slug/security/sso-credentials/revoke` (admins/owner, as
  people) — revoke them at any time, whether or not SSO is required yet.
  `409 SSO_CONNECTION_NOT_ACTIVE` without an active connection.

While the connection is active, `GET /api/orgs/:slug/security` gives an admin
`ssoCredentialImpact` and `ssoOwnerHasSecondFactor`:

```json
{
  "requireSsoForVerifiedDomains": false,
  "ssoCredentialImpact": { "apiTokens": 3, "agents": 1, "oauthGrants": 1, "legacyKeys": 3 },
  "ssoOwnerHasSecondFactor": true
}
```

The counts are the live API tokens, agents, OAuth grants and legacy keys
that reach the org (as `GET /api/orgs/:slug/credentials` lists them, so one
legacy key per member), belong to a member, the owner included, whose account
address is on one of the verified domains, and that the org does not refuse
yet. Counts by kind only, never a name or an owner. Revoking does to each
exactly what `DELETE /api/orgs/:slug/credentials/:kind/:id` does (an API
token bound to the org or one of its projects is revoked everywhere; an
account-wide token, an agent, an OAuth grant or a legacy key is refused on
the org's projects only), writes one `org.credential_revoked` audit entry
each with `reason: "sso_required"`, and sends each owner **one** security
email counting what was revoked. At most 100 per call:

```json
{
  "org": "acme",
  "revoked": { "apiTokens": 2, "agents": 1, "oauthGrants": 1, "legacyKeys": 2 },
  "remaining": { "apiTokens": 1, "agents": 0, "oauthGrants": 0, "legacyKeys": 1 },
  "ownerOnly": { "apiTokens": 1, "agents": 0, "oauthGrants": 0, "legacyKeys": 1 },
  "complete": false
}
```

Only the owner may revoke the owner's own credentials. Called by an admin who
is not the owner, the owner's covered credentials are skipped: counted in
`remaining`, and again in `ownerOnly` (absent when there are none), and never
touched. `complete` is false while some are left (call again, or, for
`ownerOnly`, ask the owner) or when a revocation failed part way (`error`
says why; those before it stand). An admin's own
covered credential is revoked too, so an admin calling with one of their own
account-wide tokens loses it on the org from the next request.

While it is on, browser sign-in other than the org's SSO is refused for
addresses on the connection's verified domains, and such accounts' other
browser sessions end on next use (`401 SSO_REQUIRED` for an API call riding
the cookie). API tokens, agent tokens and OAuth grants are not affected
unless revoked as above. The owner keeps a magic-link break-glass that also
asks for their passkey: an owner with none is refused, with no session,
audited as `org.sso_break_glass_refused` and emailed to the owner and every
other admin. A break-glass sign-in that passes is audited as
`org.sso_break_glass_sign_in`, emailed to the owner and every other admin,
and limited to a 12-hour session that can't be refreshed. Disabling or
deleting the connection, changing its domains, or any other change to it
after the setting was turned on, turns the requirement off and audits why
(rotating the SCIM token or saving the same domains keeps it). See
[Organization single sign-on](/reference/authentication/#organization-single-sign-on).

#### Credentials that reach the org

- `GET /api/orgs/:slug/credentials` — the live API tokens, agents and OAuth
  grants (MCP connections, CLI sign-ins) of the org's members, its owner
  included, that can reach the org's projects: API tokens bound to the org or
  one of its projects, account-wide API tokens, agents with their own token,
  and OAuth grants; and every live member's legacy account key
  (`kind: "legacy_key"`, `name: "Legacy API key"`, `scope: "read_write"`,
  `reach: "wider"`, never expiring, `createdAt` the account's creation),
  listed for each member because Stratum can't tell whether one is in use.
  Each with its `kind` (`api_token`, `agent`, `oauth_grant` or `legacy_key`),
  `id`, `owner` (`id`, `username`), `name`, `scope`, `createdAt`,
  `lastUsedAt`, `expiresAt`, `reach`, `refusedForOrg` and `revocable` (false
  for the org owner's own credentials when the caller is not the owner).
  Never a token value, hash or prefix. A legacy key's `id` is derived from the
  key the account holds now, so it changes when the key is rotated or
  disabled. Each kind lists at most 5,000, newest first, counting only live
  credentials that reach the org: expired tokens and grants, and API tokens
  bound to other orgs or personal projects, never use up the cap. When a kind
  has more, or the listing stops reading before it has checked every row of
  a kind, the answer adds `truncated: true`, and the list may be incomplete.
- `DELETE /api/orgs/:slug/credentials/:kind/:id` — revoke one. `reach: org`
  (bound to the org or one of its projects): the token is revoked and stops
  working everywhere (`outcome: "revoked"`). `reach: wider` (an account-wide
  token, an agent, an OAuth grant, a legacy key): it is refused on the org's
  projects only and keeps working elsewhere (`outcome: "refused_for_org"`);
  refusing an agent also refuses the grants that act as it. Already refused:
  `outcome: "unchanged"`, nothing written. A credential that does not reach
  the org, or a legacy key id for a key since rotated, is `404`. The org
  owner's own credential, for anyone but the owner, is
  `403 OWNER_CREDENTIAL`, nothing written. A revocation can't be undone: the
  credential's owner makes a new one (for a legacy key, rotates it). Each
  revocation writes one `org.credential_revoked` audit entry and emails the
  credential's owner.

```json
{
  "outcome": "refused_for_org",
  "changed": true,
  "credential": {
    "kind": "api_token",
    "id": "tok_8f2c…",
    "owner": { "id": "usr_…", "username": "sam" },
    "name": "laptop",
    "scope": "read_write",
    "createdAt": "2026-11-02T09:14:00.000Z",
    "lastUsedAt": "2026-12-22T18:40:00.000Z",
    "expiresAt": null,
    "reach": "wider",
    "refusedForOrg": true,
    "revocable": true
  }
}
```

Both are for org admins and the owner, as people: a member who is not an admin
gets `403`, anyone else the missing-org `404`, and an agent credential `401`.
A refused credential gets `403 CREDENTIAL_REFUSED_BY_ORG` with `org` on the
org's projects (including git and MCP) and `/api/orgs/:slug/` endpoints, except
reading the security policy and leaving the org; `503` with the same code when
the refusals can't be read. The MCP tools are `stratum_list_org_credentials` and
`stratum_revoke_org_credential`. See
[Organization credentials](/guides/org-credentials/).

### Members and teams

Any member can leave with `DELETE /api/orgs/:slug/members/<own user id>`, even
when the org's second-factor policy or IP allowlist blocks them. The owner cannot leave
(`409 OWNER_CANNOT_LEAVE`). Removing anyone else requires an org admin, and the
owner can't be removed by anyone (`409 OWNER_CANNOT_BE_REMOVED`). The org's last
admin can't leave or be removed either (`409 LAST_ORG_ADMIN`). A removed member
also leaves every team of the org, so adding them back later gives them plain
member access until they are put on a team again. A refused removal changes
nothing.

A removal takes effect on the member's next request. Their API tokens bound to
the org are revoked with the removal (`401` from then on), and the removal's
`org.member.removed` audit entry lists them in `revokedTokenIds` (an empty list
when there were none); adding the person back doesn't bring a revoked token
back. Their other credentials are not revoked: unbound API tokens, tokens bound
to another org or to a project, agents and OAuth grants are refused by the
org's projects as anyone outside the org is (a private project reads as `404`),
and reach the org again only if an admin adds the person back. The invites they
sent for the org that are still open are withdrawn and can't be accepted. What they made in the org's
projects stays: their workspaces keep their work, and from then on only an org
admin can commit to or delete them; their open changes stay visible to the org,
and an admin can still merge or reject them; the webhooks they created keep
delivering, since a webhook belongs to its project (see [Project
webhooks](/guides/getting-started/#project-webhooks)). The org's
members page (`/orgs/{slug}/members`) lists those webhooks for its admins under
**Webhooks from former members**: each one's project, URL, who created it and
whether it is active. A member the org's identity provider deactivates over
SCIM keeps their place in the org, but every credential they hold is refused
with `401` (see [Authentication](/reference/authentication/)); nothing is revoked, so
reactivating the account restores them. Their workspaces, changes and webhooks
stay the same way (the members page lists their webhooks too, marked
deactivated), and the invites they sent can't be accepted while their account
is disabled.

Members and teams are managed under `/api/orgs/{slug}/members` and
`/api/orgs/{slug}/teams` by the org's admins: a member who isn't one gets
`403` from those changes, and anyone else the same `404` as a missing org.
Listing the org's teams (`GET /api/orgs/{slug}/teams`) is open to every member. Add and remove a member (by user id, or by username
with `{ "username": "sam" }` and `DELETE /api/orgs/{slug}/members/by-username/sam`;
an unknown username is `404 USER_NOT_FOUND`), change a member's role
(`PATCH /api/orgs/{slug}/members/{uid}` with `{ "role": "admin" }`), create,
list and delete a team, and add and remove a team's members. Only a member of
the org can be added to one of its teams: anyone else, including an id no
account has, is refused with `400 NOT_ORG_MEMBER`. An org always
keeps at least one admin: making the last admin a member is refused with
`409 LAST_ORG_ADMIN`, so make someone else an admin first. Only the owner can
make themselves a member; another admin trying it gets
`409 OWNER_CANNOT_BE_DEMOTED` (making the owner an admin again is open to any
admin). The owner keeps every admin power whatever role their membership
shows, or with no membership at all, here and on every other org admin route:
sending invites included, and the owner's invites stay valid. In the browser, org
admins add people by username and change roles on `/orgs/{slug}/members`, linked from **Settings** under
Organizations. See the
[OpenAPI specification](/reference/openapi/) for the exact routes and schemas.

Every add, removal, and role change of a member, and every team created,
deleted, joined, or left, is recorded in the org's audit log below.

Who may call each write route of an org and its projects is listed in one
table, in
[`tests/role-matrix.test.ts`](https://github.com/stratum-eng/stratum/blob/main/tests/role-matrix.test.ts):
for every route, the lowest caller it lets in (org admin, a member with write
through a team, any member, an admin's agent) and the answer everyone else
gets. The test fails when an answer changes or a new write route has no row.
Creating a project (`POST /api/projects`), whose org comes from the request
body, is tested on its own.

### AI review usage (org admins)
`GET /api/orgs/:slug/usage`

This month's AI review count and cost (in UTC), for the org and each of its
projects, as the org's usage page shows them. A review that recorded no
dollars, on a project's own key or a model with no price, is counted in
`notPriced` rather than as free. Only the org's admins, its owner always
among them, can read it. Anyone else, a member included, gets the same `404`
as a missing org.

### Default policy (org admins/owner)

- `GET /api/orgs/:slug/default-policy` — the org's default policy (`content`,
  `setBy`, `setAt`), or `null` when none is set
- `PUT /api/orgs/:slug/default-policy` — `{ "content": "<yaml>" }` sets or changes it
- `DELETE /api/orgs/:slug/default-policy` — removes it

Every project of the org whose repository has no `.stratum/policy.yaml` (or
`stratum.config.json`) on its default branch is evaluated with the org's default
policy. A repository's own file always wins entirely; the two are never merged.
Projects in a personal namespace are not affected, and a default applies only
to its own org's projects. The YAML is checked with the same loader and limits
as a repository's policy file before it is stored (at most 64 KB): an invalid
one is refused with `400 POLICY_INVALID` and the loader's message, and so is one
that declares `deploys`, which belong to one repository. Nothing is stored then.

Org admins only, as people: a plain member gets `403 NOT_ORG_ADMIN`, a
non-member the same `404` as a missing org, and an agent token or an OAuth
connection bound to an agent `403 AGENT_CANNOT_SET_POLICY`. Reading is
admin-only too, because a policy can hold a webhook's literal signing key. In
the browser it is the org's **Settings** page (`/orgs/{slug}/settings`), and
agents connected as a person use the MCP tool `stratum_set_org_default_policy`.
Each set, change and removal is recorded in the audit log below as
`org.default_policy_changed`, with a hash, the size and the evaluator types but
never the policy text, and shows on the org's activity page.

### Audit log (org admins/owner)

- `GET /api/orgs/:slug/audit` — one page of the org's audit trail, newest first
- `GET /api/orgs/:slug/audit/export` — the same entries as an NDJSON download

Plain members get `403`; non-members get the same `404` as a missing org.
A token bound to a project or organization is refused with `403
TOKEN_BINDING_EXCLUDES_ROUTE`, even one bound to this org: reading the audit
log is org administration, so use a session or an unbound token.

**What lands in an org's trail.** Events about the org itself (creation,
member added/removed, role changed, teams and team membership, SSO connection
and SCIM token administration, SCIM provisioning), failed SSO sign-ins against
the org's connection, and events on projects the org owns (forced merges,
dismissed approvals, manual conflict resolutions, webhooks, branches, deploy
secrets, deployment approvals and retries, deletion requests). Account-level
events — a user's own tokens, sessions, agents — belong to no org and appear
only in the instance-wide `GET /api/admin/audit`. Entries recorded before org
scoping shipped carry no org and are likewise instance-only.

**Filters.** `action`, `actor` (actor id), `since` (inclusive) and `until`
(exclusive, both ISO-8601). Malformed values are a `400`, never silently
ignored.

**Pagination.** `limit` (1–500, default 100). The response is
`{ "entries": [...], "nextCursor": "..." }`; pass `nextCursor` back as
`cursor` for the next, older page. It is absent on the last page. Cursors are
keyset-based, so pages stay stable while new events are appended.

```bash
curl -H "Authorization: Bearer $STRATUM_TOKEN" \
  "https://app.usestratum.dev/api/orgs/acme/audit?action=org.member.role_changed&limit=50"
```

**Export.** `GET /api/orgs/:slug/audit/export` (or `?format=ndjson` on the read
route) streams one JSON entry per line for the window `[since, until)`.
`until` defaults to now and `since` to 30 days earlier; a window longer than
90 days is refused with `400`, so export long periods in consecutive windows.
If storage fails partway through, the download is aborted rather than cut
short, so a file that completes is a complete window.

```bash
curl -H "Authorization: Bearer $STRATUM_TOKEN" -o acme-audit.ndjson \
  "https://app.usestratum.dev/api/orgs/acme/audit/export?since=2026-10-01T00:00:00Z&until=2026-11-01T00:00:00Z"
```

**Failed sign-ins.** An `auth.failed` entry is written only when the attempt
identifies something real — for an org, an SSO callback that reached its
connection with a valid sign-in state (bad or expired ID token, nonce
mismatch, email outside the verified domains, a disabled account). Repeats
for the same account or connection are collapsed to at most one entry per
minute.

**Who an entry is about.** An entry's `subject` is the thing acted on, never a
person: member and role events carry the org id (team membership events the
team id), and SCIM provisioning events carry the SSO connection id. The member
or provisioned user is named in `detail.userId`. Entries written before this
change carried the user id in `subject`.

**Immutability.** The audit log is append-only: there is no API to edit or
delete an entry, and the database rejects updates and deletes. The single
exception is account erasure, which replaces the erased person's id and email
with `deleted-user` — in the actor, the subject, and any complete value in
`detail` — and changes nothing else. The database accepts every such rewrite
only to the `deleted-user` sentinel, and the subject and detail rewrites only for
an account that is being deleted.

## GitHub App installations

When the instance runs a GitHub App, outbound GitHub calls for a project —
pushing a promoted change's branch, sync, and evaluation comments and statuses
— use the app's installation token for the repository **only if that installation is linked to
the project's owner, or an [operator binding](#operator-bindings) names that
owner** for the repository's GitHub owner. A project's source URL is whatever
its owner typed, so without one of the two anyone could import another
organization's repository and have Stratum push to it with that organization's
installation. An installation that is neither linked nor covered by a binding
grants nothing, and a caller the installation refuses is **not** handed the
instance-wide `GITHUB_TOKEN` instead: that credential is reserved for owners the
operator binds explicitly.

One call at promotion is not always the app's. The pull request itself is
created with the promoting person's own GitHub authorization when they have
[connected their GitHub account](#connect-a-github-account) and it can be used,
so that GitHub records them as its author, and with the installation token
otherwise. See
[Promote to a GitHub PR](#promote-to-a-github-pr) for the rule.

A [push mirror](/guides/push-mirror/) uses the app too, and only
the app: it never falls back to `GITHUB_TOKEN`. For each push it asks for an
installation token limited to the mirror repository, so the app needs the
**Contents: read and write** repository permission there, and **Workflows: read
and write** if the project has files under `.github/workflows/`. A project that
mirrors to a repository holds it as its canonical project, exactly as a project
imported from it does.

The same rule decides which project receives a repository's webhook events
(push, pull request, review), and every repository has **one canonical
project**. The first authorized project to act on a repository, or to receive
an event for it, claims it. Another project naming the same repository can
neither receive its events nor push or report to it, until the holder is
deleted or loses its authorization. A promotion from a non-canonical project
answers `409`.

Linking proves control on GitHub, not just in Stratum, and proves it **at the
moment of linking**. Stratum sends you to GitHub to authorize the app, then asks
GitHub what you manage right now:

- An installation on a GitHub **organization** can be linked by a current
  **owner** of that organization: an active member whose role is `admin`.
- An installation on a **personal** GitHub account can be linked by that
  account.

GitHub must also list the installation as one you can reach. An installation on
any other kind of account (an enterprise) cannot be linked; use an
[operator binding](#operator-bindings). Who installed the
app is recorded for the audit trail and decides nothing: an owner who did not
install it can link it, and someone who installed it and has since left the
organization, or lost the owner role, cannot. The GitHub account that authorizes
must be the one connected to your Stratum account; sign in with GitHub once to
connect one.

The answer is used for that one request. Stratum does not store the GitHub user
token a link round trip gives it, does not log it, and asks GitHub to revoke it
before the request ends. (The only GitHub user token Stratum keeps is the one a
person stores by [connecting their account](#connect-a-github-account), which
linking neither reads nor changes.) A link, once made, is not re-checked when someone later leaves
the GitHub organization; unlink it, or suspend or uninstall the app on GitHub.

Linking is **off until the operator sets `GITHUB_APP_CLIENT_ID` and
`GITHUB_APP_CLIENT_SECRET`** (the GitHub App's own client ID and secret, not the
sign-in OAuth app's). Without both, every link attempt is refused with `501`
`NOT_CONFIGURED`. There is no weaker rule to fall back to. Unlinking, and links
that already exist, keep working.

### The setup page

`/github/app/setup` lists the installations linked to you or to an org you
administer, with a form to link, move, or unlink each. It needs no JavaScript.

- **Find installations I can link** asks GitHub which installations you manage
  and lists them (up to 30), for that browser session, for ten minutes. The
  list is a convenience: every link is still confirmed with GitHub when you
  make it, and an installation it leaves out can be linked by its number.
- Arriving with `?installation_id=N`, as GitHub sends you after installing,
  offers that installation by number. Nothing about it is shown until GitHub
  confirms it is yours.

Each link is one round trip: the form posts to Stratum, Stratum redirects to
GitHub's authorization page, and GitHub returns to `/github/app/callback`,
which lands you back on the setup page with the outcome. If the app is already
authorized for your GitHub account, GitHub returns at once without a prompt.

Users only. These endpoints are unreachable with a project- or org-bound token.
Acting on an organization (linking to it, unlinking from it, moving a link
away from it) takes an admin of that org whose session meets its
second-factor policy. Otherwise the request is refused with `403`
`SECOND_FACTOR_REQUIRED`, and the org is not offered as a link target.

### List installations
`GET /api/github/installations`

Installations linked to you or to an org you administer. A browser session
also sees the installations GitHub said it could link the last time it asked
from the setup page, for ten minutes; an API token never does.

```json
{
  "githubLinked": true,
  "linkingConfigured": true,
  "installations": [
    {
      "installationId": 777,
      "account": { "login": "acme", "type": "Organization" },
      "suspended": false,
      "linkedTo": null,
      "canLink": true,
      "canUnlink": false
    }
  ]
}
```

`linkingConfigured` is `false` when the operator has not set the two variables
above. `canLink` means only that this caller may **start** a link (a browser
session, with a GitHub account connected, on a deployment where linking is
configured); GitHub is asked afresh every time. It is always `false` for an API
token.

### Link an installation
`POST /api/github/installations/{installationId}/link`

```json
{ "org": "acme" }
```

Starts the round trip; it links nothing by itself. Omit `org` (or send `""`) to
link the installation to your personal account. It needs a **browser session**:
an API token cannot be walked through GitHub's authorization page.

A form post is answered with a `303` to GitHub. A JSON request is answered with
the URL to send the browser to:

```json
{ "ok": true, "authorizeUrl": "https://github.com/login/oauth/authorize?client_id=…&redirect_uri=…&state=…" }
```

Refused before anyone is sent to GitHub (a form post gets a `303` back to the
setup page carrying the same code as `?notice=`, in lower case):

| Status | `code` | Meaning |
|--------|--------|---------|
| `501` | `NOT_CONFIGURED` | The operator has not set `GITHUB_APP_CLIENT_ID` and `GITHUB_APP_CLIENT_SECRET` |
| `403` | `BROWSER_REQUIRED` | The request was authenticated by a token, not a browser session |
| `403` | `GITHUB_ACCOUNT_REQUIRED` | Your Stratum account has no GitHub account connected |
| `400` | `BAD_TARGET` | `org` is not an org you administer |
| `403` | `SECOND_FACTOR_REQUIRED` / `IP_NOT_ALLOWED` | The target org's policy is not met by this session |

This request says nothing about the installation itself, so an installation id
cannot be probed with it: an id that does not exist is answered the same as one
that does.

#### The callback
`GET /github/app/callback`

The GitHub App's **Callback URL**. GitHub returns here with a `code` and the
`state` Stratum issued. The `state` is single-use, expires after ten minutes,
and is bound to the browser session that started the link: presented twice, or
in any other session, it is refused and nothing changes. Stratum then exchanges
the code, checks your current access as described above, and redirects (`303`)
to `/github/app/setup?notice=<code>`:

| `notice` | Meaning |
|----------|---------|
| `linked` | The installation is linked |
| `access_checked` | (From **Find installations I can link**) the list was refreshed |
| `not_found` | GitHub does not list that installation for you, or it does not exist. The two are deliberately indistinguishable |
| `not_authorized` | You do not manage the account it is installed on right now: GitHub lists it for you but you are not an owner of that organization (or are not that personal account), or you hold its Stratum link and GitHub no longer lists it for you |
| `linked_elsewhere` | It is linked to a Stratum owner you do not hold. Moving a link takes the current owner, or an admin of the current owner's org, as well as control on GitHub |
| `bad_target` | You stopped administering the target org while at GitHub |
| `second_factor_required` / `ip_not_allowed` | An org policy on the target, or on the org the link is being moved away from, is not met |
| `github_account_mismatch` | You authorized as a different GitHub account than the one connected to your Stratum account |
| `authorization_denied` | You cancelled on GitHub |
| `state_invalid` | The `state` was missing from this session, expired, or already used |
| `github_unavailable` | GitHub could not be asked. Nothing is linked on a guess; try again |
| `not_configured` | The operator removed the credentials mid-flight |

Stratum reads at most 10 pages of 100 from each of the two GitHub lists it
consults: the installations GitHub lists for you, and your organization
memberships. Past that it stops. An installation beyond the first 1,000 that
GitHub lists for you is answered `not_found`, and an organization beyond your
first 1,000 active memberships is answered `not_authorized`, exactly as if
GitHub had not listed it.

Each installation serves one Stratum owner. Controlling the GitHub account
never lets you take a link away from the Stratum account its admins chose:
they unlink it first.

A callback that carries a `code` but no `state` is the redirect GitHub makes
straight after an install. Stratum does not redeem that code. It sends you to
the setup page for that installation, where you link it with a round trip of
your own.

### Unlink an installation
`POST /api/github/installations/{installationId}/unlink`

Allowed for the linked user, or an admin of the linked org. The installation's
repositories then serve no project until it is linked again (or an operator
binding covers them).

### Connect a GitHub account

Separate from installations: this is one person letting Stratum open the pull
requests **they** promote as them, so that GitHub records them as the author
and not the app. See
[Who the pull request is opened as](/guides/code-review/#who-the-pull-request-is-opened-as).

`POST /github/app/connect`

A browser session only. Redirects to GitHub to authorize the app, and GitHub
returns to the same [callback](#the-callback) as linking. The account that
authorizes must be the GitHub account the Stratum account signs in with;
anything else is refused and the authorization revoked. On success Stratum
stores the user access token, and the refresh token when the app issues expiring
tokens, encrypted with `GITHUB_USER_TOKEN_SECRET`. This is the only GitHub user
token Stratum keeps: the token a link round trip uses is still revoked before
that request ends.

`POST /github/app/disconnect`

A browser session only. Deletes the stored authorization and asks GitHub to
revoke the token. The same happens when the account is deleted. The stored
authorization is also deleted, with nothing left to revoke, when GitHub reports
that the person revoked the app (`github_app_authorization` webhook), when
GitHub refuses to renew it, and when GitHub answers `401` for it at a
promotion.

Both end with a redirect to `/settings#github` carrying a fixed notice code.
There is no JSON form of either. They need **`GITHUB_APP_CLIENT_ID`,
`GITHUB_APP_CLIENT_SECRET` and `GITHUB_USER_TOKEN_SECRET`**; without all three
the settings card is not shown, connecting is refused, and every pull request
is opened with the instance's own credential.

Stored authorizations are deliberately left out of database backups. After a
restore, people connect again.

### Operator bindings

`GITHUB_ALLOWED_OWNERS` binds a GitHub owner to the Stratum owner allowed to
act on its repositories without an installation link. It is a comma-separated
list of entries naming the Stratum owner **by id**:

```
GITHUB_ALLOWED_OWNERS = "acme=org:org_0123abcd,acme-labs=user:usr_4567ef01"
```

An entry admits only projects owned by that org or user, or by an agent whose
owner is that user. It covers the GitHub App on those repositories and is the
**only** way a project can use the instance `GITHUB_TOKEN`.

Ids are used rather than `@namespace` names because a namespace can be renamed
or deleted and then claimed by someone else, who must not inherit the binding.
Any other entry, including `githubOwner=@namespace`, is ignored, with a warning
in the logs. It does not admit every project. Members can read an org's id
from `GET /api/orgs/{slug}` (`org.id`), and their own from `GET /api/users/me`.
The former name, `GITHUB_APP_ALLOWED_OWNERS`, is still read, and the two lists
combine.

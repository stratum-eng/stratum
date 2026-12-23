# Projects API

## List Projects
`GET /api/projects`

## Create Project
`POST /api/projects`

## Get Project
`GET /api/projects/{namespace}/{slug}`

`remote`, the internal storage address the project's repository lives at, is
included only for callers who can write to the project. Everyone else clones
from `https://<host>/<namespace>/<slug>.git`.

## Provenance
`GET /api/projects/{namespace}/{slug}/provenance`

The merged changes' provenance records (agent, model, prompt hash, evaluation
score), newest first, for anyone who can read the project. `limit` is a
positive integer up to 200; a missing or invalid value returns 50.

## Import from GitHub
`POST /api/projects/{namespace}/{slug}/import`

See the [Importing from GitHub guide](../../user-guide/importing.md) for the
available options, how to track an import's progress, and keeping the project
in sync with its source.

## Check a policy file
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
[Getting started](../../user-guide/getting-started.md#3-write-your-evaluation-policy).

## Delete Project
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

## Move a project into an organization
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

## List Branches

`GET /api/projects/{namespace}/{slug}/branches`

Returns `{ defaultBranch, branches: [{ name, oid }], truncated, totalBranchCount }`.
Read from the remote's ref advertisement, so the cost does not grow with the
branch count. Capped at 200 — `truncated` says so explicitly, and the default
branch is never the entry dropped.

## Create Branch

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

## Delete Branch

`DELETE /api/projects/{namespace}/{slug}/branches/{name}`

Hierarchical names are passed as real path segments
(`.../branches/release/2.x`); a percent-encoded slash (`release%2F2.x`) names
the same branch, since each path segment is decoded individually.
**Writers only.** The default branch cannot be deleted —
`409 DEFAULT_BRANCH_PROTECTED`.

## List Tags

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

## Push mirror

Keeps a GitHub repository a read-only, fast-forward-only copy of the project's
default branch and tags. The [push mirror guide](../../user-guide/push-mirror.md)
covers setup, the GitHub App permissions it needs, and recovery.

Every endpoint is for **project admins**: the project's owner, or an owner or
admin of the organization that owns it. A writer who is not an admin gets `403`,
anyone else `404`, and an agent `401`.

### Get the mirror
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

### Configure the mirror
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
[Pull requests on the mirror](../../user-guide/mirror-pull-requests.md) and its
[Dependency updates](../../user-guide/mirror-pull-requests.md#dependency-updates)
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

### Resume the mirror
`POST /api/projects/{namespace}/{slug}/mirror/resume`

Clears a `failed` or `diverged` state and queues a push. Returns `202` with the
mirror. It never forces: a repository that is still diverged is reported as
diverged again. On a healthy mirror it queues a push now.

### Remove the mirror
`DELETE /api/projects/{namespace}/{slug}/mirror`

Deletes the configuration and status. The GitHub repository is not changed.

### Resync from GitHub (break-glass)
`POST /api/projects/{namespace}/{slug}/resync`

Fast-forwards the project's default branch to the same branch on GitHub. This
is the one exception to the read-only mirror, for a fix that had to land on
GitHub while Stratum could not merge. **The commits it brings in are not
evaluated.** Read [the guide](../../user-guide/push-mirror.md#break-glass-resync-from-github)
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

#### Dry run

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

## Merge freeze

Stops every merge into one project while a cutover or a rollback runs. While
merges are frozen, `POST /api/changes/{id}/merge` and the
[batch merge](changes.md#merge-a-batch) answer `409 MERGE_FROZEN` for everyone,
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

### Get the freeze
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

### Freeze or lift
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

## Who could approve a change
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

## Dismissing the setup card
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

## Browsing a branch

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

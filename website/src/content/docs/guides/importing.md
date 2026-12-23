---
title: "Importing from GitHub"
description: "Import a repository from GitHub, GitLab, or Bitbucket, track progress, and keep the project in sync with its source."
editUrl: "https://github.com/stratum-eng/stratum/edit/main/docs/user-guide/importing.md"
---

Stratum imports repositories from **GitHub, GitLab, and Bitbucket**. Imports run
as background jobs, so large repositories don't block the request. The complete
request/response contract for every endpoint on this page is in the
[OpenAPI specification](/reference/openapi/).

Examples use the hosted instance and a user API token — substitute your own
host and token:

```bash
export STRATUM_HOST=https://app.usestratum.dev
export STRATUM_API_KEY=stratum_user_xxxxx
```

## Start an import

```bash
curl -X POST "$STRATUM_HOST/api/projects/@username/repo/import" \
  -H "Authorization: Bearer $STRATUM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"url": "https://github.com/owner/repo", "branch": "main"}'
```

A successful
request returns `201` with an `importId` and `status: "queued"`. Imports are
rate limited (3 per minute per user, 1 concurrent import per project). If the
project already exists with an incomplete import, the import is re-triggered
and `200` is returned.

### Size check before the import starts

Before anything is created, Stratum checks the repository against the storage
limits of [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/platform/limits/),
where its Git data lives: **1 GB per repository** and **32 MiB per file**. It
uses what the provider's API reports, without cloning: the repository's size
(GitHub, GitLab) and, on GitHub, the size of every file at the tip of the branch
being imported.

| Result | What happens |
| ------ | ------------ |
| Fits | The import starts. The `201` response carries `sizeCheck` with `verdict: "fits"`. |
| Too big | Nothing is created. The API answers `422` with `code: "IMPORT_TOO_LARGE"`, an `error` that says what is over which limit and what to do, and the same in `sizeCheck`. The new-project form shows it above the fields. |
| Might not fit | A full-history import at 80% of the limit or more, a shallow import of a repository whose whole history is over 1 GB and whose files could not be shown to be small, or a repository with more files than GitHub lists at once (100,000). The API imports and returns `verdict: "warn"` with the reasons. The form shows them once and offers **Import anyway**. |
| Unchecked | The provider could not be asked (rate limit, timeout, an unknown host). The import starts as before, with `verdict: "unchecked"`. |

A file over 32 MiB is refused because Artifacts rejects it; move it to Git LFS
(the pointer file imports as ordinary text) or a release download, or import a
branch without it. A full-history import over 1 GB is refused; the default
`depth` of 10 imports only recent commits, which is usually much smaller. The
whole-history size is what the provider reports, so it can rule a shallow import
in but never out.

The check looks at the files at the branch tip only. A file over 32 MiB that
appears only in older commits inside `depth` is not seen, and that import still
fails when Artifacts refuses it.

### Repositories too large to list

Stratum lists a repository's files in the browser only up to **200,000** files
and folders in one tree. When it has to read the tree folder by folder (for
example when the full listing is unavailable or too deep), the limit is
**500** folders. Past either limit, the project page shows a notice and the `git clone` command in
place of the file list, README and recent commits, and the files API answers
`413` with `ARTIFACTS_TREE_TOO_LARGE`. Changes, reviews and merges do not
depend on that listing; browse the files in a local clone. The import itself
finishes, and its result says the submodule scan was skipped because the
repository is too large to list.

### Importing into an organization

Put the organization's namespace in the path to import straight into it:

```bash
curl -X POST "$STRATUM_HOST/api/projects/@acme/repo/import" \
  -H "Authorization: Bearer $STRATUM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"url": "https://github.com/owner/repo"}'
```

The target is either your own namespace or an organization where you have
**write** access: you are an org owner or admin, or a member of a team with
`write` or `admin` permission (a `read` team does not count). The project is owned
by the organization, exactly as if it had been created with
`POST /api/projects` and `"org": "acme"`. Anything else — an organization you
are not a member of, one where you are read-only, one that does not exist — is
refused with `403`. The same rule covers retrying, cancelling and deleting the
import; the status and progress endpoints only need read access to the project.
A private import counts toward the private-project limit exactly as creating a
private project there does. A token bound to one project or organization cannot
import.

### Moving a personal import into an organization

Imported into your own namespace before the organization existed? Move it:
on the project's **Settings** page, **Move to an organization** lists the
organizations you're an admin of. Pick one and type the project's path to
confirm. Over the API:

```bash
curl -X POST "$STRATUM_HOST/api/projects/@you/repo/move" \
  -H "Authorization: Bearer $STRATUM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"org": "acme", "confirm": "@you/repo"}'
```

`@you/repo` becomes `@acme/repo` and keeps its repository, branches,
workspaces, changes, issues, settings and secrets. Every member of the
organization can then see it, at the level their team grants. Old links, API
paths and git remotes forward to the new path for anyone who can read the
project. You must own the project and be an admin of the organization. If the
project is linked to a GitHub repository, link that GitHub account's Stratum
GitHub App installation to the organization first. The move waits for running
evaluations and imports to finish, and can't be undone from the settings page.
See [the endpoint](/reference/endpoints/#move-a-project-into-an-organization)
for every refusal.

### Private GitHub repositories

A private GitHub repository is imported, synced and read for issues through
the Stratum GitHub App, never anonymously and never with an instance-wide
GitHub token:

1. Install the Stratum GitHub App on the repository, with the **Contents**
   permission (and **Issues: read**, to import its issues).
2. Link the installation to the account or organization the project will
   belong to, at `/github/app/setup`. An import into an organization needs the
   installation linked to that organization.
3. Import as usual. The project is private; asking for `"visibility": "public"`
   is refused with `400`.

Before anything is created, the import checks that an installation linked to
the project's owner covers the repository. Without one it is refused with
`403` and code `GITHUB_PRIVATE_REPO_NOT_LINKED`, whose message names the fix. A
repository GitHub answers `404` for is checked the same way, since a private
repository looks missing to anyone who can't see it.

Each import, sync and issue import mints its own installation token, limited to
that one repository with read-only access, and sends it only to that
repository's `github.com` address. The token is never stored, logged or put in
a URL. If the installation is removed or unlinked, the next sync fails with the
same message until it is linked again.

Bulk import (`POST /api/bulk-import`) takes private GitHub repositories the same
way, checking each repository in the batch against its own project's owner
before anything is created for it. A repository that no linked installation
covers, or one asked to be public, fails on its own with the message a single
import gives, and the rest of the batch goes ahead.

### Options

| Field        | Default                   | Description |
| ------------ | ------------------------- | ----------- |
| `url`        | (required)                | An `https://` repository URL on `github.com`, `gitlab.com`, or `bitbucket.org`. `http://` and SSH (`git@…`) URLs are refused, by single and bulk import alike. |
| `branch`     | provider's default branch | Branch to import. When omitted, Stratum asks the provider API for the repository's real default branch; if that lookup fails the import falls back to `main` (fail-open) and logs a warning. |
| `depth`      | `10`                      | Shallow clone depth: an integer from 1 to 1000, or `0` / `"full"` to import the branch's full history. |
| `visibility` | `private`                 | `private` or `public`. |

## Track progress

Poll the status endpoint:

```bash
curl -H "Authorization: Bearer $STRATUM_API_KEY" \
  "$STRATUM_HOST/api/projects/@username/repo/import/status"
```

This returns an `ImportProgress` object: a `status` (`queued`, `cloning`,
`processing`, `completed`, `failed`, `cancelled`, …), a `progress` object
(`totalFiles`, `processedFiles`, `currentFile`, `bytesTransferred`,
`totalBytes`), and any `errors` and `logs`. Polling also recovers an import that
has been in an actively-progressing state (`cloning`, `processing`, `syncing`,
`cancelling`) for more than **20 minutes** without its timestamp advancing.
`queued` is deliberately excluded — a job waiting to be picked up is not
stalled, and the scheduled sweep covers it under a one-hour grace period.

`processedFiles` and `totalFiles` are not an incrementing counter: they are
both written once, from the file walk that builds the repository snapshot, in
the `processing` phase just before the status becomes `completed`. Expect them
to stay at `0` for the whole clone and then jump to the final count.

One exception: the snapshot write handles its own failures and returns no
count, and the import is still marked `completed` in that case. So a completed
import whose `processedFiles` and `totalFiles` are both `0` means the snapshot
could not be built — not that the repository was empty. The repository itself
imported fine; only the file listing is missing.

Or subscribe to Server-Sent Events instead of polling — the stream emits the
same `ImportProgress` JSON as an SSE `data:` line every 2 seconds until the
import completes, fails, or is cancelled:

```bash
curl -N -H "Authorization: Bearer $STRATUM_API_KEY" \
  "$STRATUM_HOST/api/projects/@username/repo/import/stream"
```

A failed import can be retried with
`POST …/import/retry` (rate limited like the initial import), and an ongoing
one cancelled with `POST …/import/cancel`.

Each queued import or sync works on its own job and writes its status to that
job alone, never to a newer import of the same project. A late or repeated
delivery whose job is gone (cancelled and cleared away, or deleted) is dropped:
it does not clone, sync or update the project, and writes no status. A job
that goes away while it runs stops at its next step.

**A large import that timed out can still finish on its own.** Stratum waits
two minutes for the repository to be copied, then marks the import `failed`
(and a queued import sends its failure email). The copy carries on, though, and
on instances that receive Artifacts repository events Stratum finishes the
import when the copy is done: the status moves to `completed` and the project
opens, with no retry needed. Only an import that ended as `failed` is finished
this way, and only when it is still the project's newest import and the copied
branch and source match what was asked for. An import refused for submodule
content stays refused. Without the events (see the `RepoEventsWorkflow` blocks
in [Push mirror](/guides/push-mirror/)), retry the import as before.

## Sync

Keep an imported project in sync with its source repository. Trigger a sync
check — when the source has new commits, a background sync is queued:

```bash
curl -X POST "$STRATUM_HOST/api/projects/@username/repo/sync" \
  -H "Authorization: Bearer $STRATUM_API_KEY"
```

The response reports `hasUpdates`, `commitsBehind`, `latestCommit`, and
`lastSyncedCommit`, plus an `importId` and `status: "queued"` when a sync was
actually started.

Check state with `GET …/sync/status`, which returns a `SyncStatus` object
(`lastSyncStatus`: `success` / `failed` / `in_progress` / `idle`,
`lastSyncedAt`, `commitsBehind`, `autoSyncEnabled`, and an `importProgress`
object while a sync is active), or follow it live over SSE with
`GET …/sync/stream` — the sync-status object is emitted every 2 seconds until
the sync succeeds or fails, and the stream self-closes after 5 minutes.

One sync runs at a time per project. While a sync is running, a push to the
source and `POST …/sync` both stand aside; the latter answers `400` with "A sync
is already in progress for this project". `lastSyncStatus` reads `in_progress`
while it runs. The sync frees the project when it finishes, fails for the last
time, is cancelled, or is dropped because its import job was deleted, so the
next push or `POST …/sync` runs straight away instead of waiting. A sync frees
the project only for itself: if a newer sync has started meanwhile, that one
keeps running and keeps the project. Two pushes that arrive together start one
sync, not two. A sync that never reports back cannot hold a project forever:
after 30 minutes the next push or `POST …/sync` runs.

Enable automatic syncing with the request below. Changing sync settings is
for the project's admins (its owner, or the owner and admins of the
organization that owns it), like the project's other settings: a member with
write through a team gets `403`, and anyone else `404`. Running a sync
(`POST …/sync`) still takes write access.

```bash
curl -X POST "$STRATUM_HOST/api/projects/@username/repo/sync/settings" \
  -H "Authorization: Bearer $STRATUM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"autoSyncEnabled": true}'
```

When syncs run:

- **Pushes sync as they happen.** A push to the source's default branch reaches
  Stratum as a GitHub webhook and starts a sync straight away.
- **Stratum also checks hourly for a missed push.** GitHub does not resend a
  webhook that was lost. Once an hour Stratum reads the head of each following
  project's default branch on GitHub (one GitHub API read per project) and
  compares it with the commit it last synced. When they match, nothing else
  happens. When they differ, a second read asks GitHub how the two compare.
  When GitHub is ahead, the same sync a push would start runs, and the
  project's sync history records it as `auto` with the reason
  `missed webhook`, so a lost delivery is visible. When the branch is behind or
  has diverged (it was force-pushed or reset), or GitHub no longer has the
  commit Stratum last synced, that is not a missed push, so nothing is started;
  sync it yourself if you want Stratum to follow. A project is checked when it
  follows a GitHub repository (no push mirror) and either has auto-sync on or
  is linked to the Stratum GitHub App. The read uses the App's token for that
  one repository where the App is linked, and is anonymous otherwise; a private
  repository is never read anonymously. At most 200 projects are checked an
  hour, the ones checked longest ago first. A GitHub rate limit ends that hour's
  check early, and so does a slow GitHub: no project's check starts more than
  four minutes into the run. Projects left out come first the next hour. A project that has never finished a sync has no commit to
  compare against, so it waits for its next push, or the daily sync if
  auto-sync is on.
- **Auto-sync runs a full sync daily** (06:00 UTC on the hosted instance) for
  every project with `autoSyncEnabled`.

The settings endpoint still accepts a `syncFrequency` field for compatibility,
but it is **ignored**: nothing reads it, and it does not change when syncs run.
The sync settings page no longer offers it. Trigger `POST …/sync` yourself to
sync at any other time. Past runs are listed by `GET …/sync/history`
(paginated with `limit`/`offset`); each run carries its `trigger` (`manual`,
`webhook` or `auto`) and, for a catch-up after a missed push,
`reason: "missed webhook"`. The sync page shows the same runs, for example
"Auto (missed webhook)".

A project with a [push mirror](/guides/push-mirror/) enabled does not sync. Its
GitHub repository is a copy that Stratum pushes to, not a source it follows.
`POST …/sync` sent as JSON (`Content-Type: application/json`) answers
`409 PUSH_MIRROR_ENABLED`; the same request sent as a form, which is what the
project page's button does, is redirected back to the project page. If the
mirror's state cannot be read, the answer is `503 PUSH_MIRROR_UNKNOWN` and
nothing is synced. The daily auto-sync and the hourly missed-push check skip
the project in both cases. `GET …/sync/status` then carries the mirror's state in its
`mirror` field.

## Failure notifications

If a **queued** import fails, Stratum emails the user who started it, plus one
operator copy. (A deployment with no import queue configured falls back to
processing the import directly in the request, and that path sends no failure
notification at all — it is a development fallback, not the normal path.)

Sending requires two things:

- **An `EMAIL` binding on the Worker.** Without it no failure notification is
  sent, whatever the addresses below are set to.
- **At least one resolvable recipient.** The operator copy goes to
  `ADMIN_EMAIL`, or — when `ADMIN_EMAIL` is unset — to `EMAIL_FROM_ADDRESS`.
  Leaving `ADMIN_EMAIL` unconfigured therefore does not switch the operator copy
  off; it redirects it to the sender address.

When the initiator's address cannot be resolved, the operator copy is still
sent, and identical addresses are de-duplicated so nobody is mailed twice. A
failure is reported only in the logs when the `EMAIL` binding is absent, or when
neither an initiator address nor an operator address can be resolved.

## Current limitations

What import does **not** do yet:

- **Private repositories on GitHub only.** A private GitHub repository imports
  through the Stratum GitHub App, singly or in a bulk import (see
  [Private GitHub repositories](#private-github-repositories)). A private
  repository on another provider is not supported. Public repositories are
  cloned anonymously.
- **Git data only.** Pull requests, releases, and tags are not imported — only
  the selected branch's commit history and files. Issues come across in a
  separate step once the import completes: see
  [Importing issues from GitHub](/guides/issues/#importing-issues-from-github).
- **Single branch.** Only one branch is imported per project. The clone is a
  `singleBranch` clone; it is bounded by `depth` only for shallow imports —
  `depth: 0` (or `"full"`) omits the cutoff and fetches the whole history of
  that one branch.
- **No self-hosted instances.** Only `github.com`, `gitlab.com`, and
  `bitbucket.org` URLs are recognized; GitHub Enterprise Server and self-hosted
  GitLab are not supported.

Bidirectional GitHub sync — inbound webhooks and outbound PR promotion, i.e.
**layer mode** — is covered in
[Getting started](/guides/getting-started/#choose-your-level-of-buy-in-layer-mode-vs-forge-mode).

## Unsupported content

**Git submodules are not supported.** A repository containing a gitlink tree
entry (the `160000` mode git uses for a submodule reference) at any depth, or a
root-level `.gitmodules` file, is rejected. A gated push is refused over the
git protocol, `POST /api/projects/{namespace}/{slug}/changes` answers 400, and an import
ends as `failed` — each carrying an explanatory message rather than a
machine-readable submodule code.

On import the check is best-effort. When the just-imported tree can be read,
submodule content fails the import with `status: "failed"` — before the
project is ever marked imported. When the tree cannot be read at all (the read
token cannot be minted, the clone fails, or the scan itself errors) the import
proceeds with a warning and is left unscanned, rather than failing a healthy
repository because of an infrastructure hiccup. So a completed import is not
on its own proof that a repository is submodule-free.

The same scan runs whenever a change is created — on a gated push to a
project's default branch and on `POST /api/projects/{namespace}/{slug}/changes` alike —
and there it is unconditional: a change carrying submodule content is refused,
and so is one whose scan could not run. That is the gate that keeps submodule
content out of a merge.

This is deliberate: git's checkout silently drops a gitlink entry when
Stratum's server-side git layer materializes a working tree, so partially
importing a repo with submodules would let a later merge quietly corrupt it
rather than fail loudly. Remove submodules (or flatten them into the repo)
before importing, or push to a workspace remote for content that never
touches the default branch. Full submodule support (recursive clone and
browsing) is tracked for later; see
[`CURRENT_CAPABILITIES.md`](https://github.com/stratum-eng/stratum/blob/main/docs/CURRENT_CAPABILITIES.md).

# Workspaces API

## List Workspaces
`GET /api/workspaces/{namespace}/{slug}/workspaces`

Needs write access to the project. A workspace is an in-progress fork, so even
on a public project the list (and each workspace's git remote) is for the
people who can write to it; anyone else gets `404`, as for a project they
cannot see.

## Request IDs

Every answer from these endpoints carries an `X-Request-Id` header, refusals
included (`401`, `403`, `429`), and an answer with a `5xx` status also carries
it as `requestId` in its JSON body:

```json
{ "error": "Internal error", "requestId": "3f0c9b1e-…" }
```

The id is logged with the failure on the server. Quote it when you report one.

## Who may write a workspace

A workspace belongs to the person who created it. Commits, updates, remote
credentials, pushes over git and deletes on it are for its creator (and their
agents, which act as them) and for the project's admins: a personal project's
owner, or the owner or an admin of the organization that owns it. The admin
override is for the admin as a person: an agent acting for an admin writes only
the workspaces its owner created, and gets the same `404` as any other
non-creator on another member's workspace. A workspace from before creators
were recorded is for the project's admins alone, and on a personal project for
its owner's agents too.

## Locked Workspaces

A workspace whose work was turned down is locked: once it has no open change
and its newest settled change was rejected (by a maintainer, or by closing its
pull request), commits, updates, remote credentials and new changes on it are
refused with `409 WORKSPACE_LOCKED` (with `rejectedChangeId`), and a `git push`
to it is refused in-protocol with the same words. Its writers can still read
and clone it. To continue the work, start a new workspace.

## Create Workspace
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

## Commit Changes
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

## Send a Commit Part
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

## Update a Workspace from the Default Branch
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

## Mint a Workspace Remote Credential
`POST /api/workspaces/{namespace}/{slug}/workspaces/{name}/remote-credential`

Returns the workspace's git remote and a short-lived `stratum_git_` credential
for it. Backs the MCP tool `stratum_workspace_remote`; see
[Pushing from a local checkout](../../user-guide/mcp.md#pushing-from-a-local-checkout).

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

## Delete a Workspace
`DELETE /api/workspaces/{namespace}/{slug}/workspaces/{name}`

Deletes the workspace and its git repository. Backs the MCP tool
`stratum_delete_workspace`; see
[Deleting a workspace](../../user-guide/mcp.md#deleting-a-workspace).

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

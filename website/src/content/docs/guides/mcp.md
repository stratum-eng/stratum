---
title: "The Stratum MCP server"
description: "Connect any MCP-capable agent or editor to the evaluation-gated change flow over the hosted /mcp endpoint — OAuth 2.1, nothing to install."
editUrl: "https://github.com/stratum-eng/stratum/edit/main/docs/user-guide/mcp.md"
---

Stratum serves [MCP](https://modelcontextprotocol.io/) directly from the Worker
at **`/mcp`**, so any MCP-capable agent or editor — Claude Code, Cursor, Zed,
Copilot, custom agents — can read a project, fork a workspace, commit, and
propose governed changes. There is nothing to install: you point your client at
a URL and approve the connection in your browser.

Stratum's governance invariants hold over MCP exactly as they do over the REST
API, because the tools call the same route handlers: a change cannot merge past
failing evaluators, review verdicts are a human gate, and every merged change
keeps its provenance and cost records. The protocol is a doorway, not a bypass.

(This server is distinct from the docs site's own
[agent discovery surface](https://docs.usestratum.dev/reference/agent-discovery/),
which serves documentation to agents. This one operates on your projects.)

## Connecting a client

The endpoint is `/mcp` on your own Stratum instance. The examples below use
`https://app.usestratum.dev`, the maintainer's hosted instance — **if you
self-host, substitute your own Worker's origin.** Pointing a client at someone
else's instance sends your tool calls there, along with any credential you
configure by hand.

**Settings → Connected applications** shows your instance's full MCP address
and the Claude Code command for it; click either to select all of it.

<!-- Do NOT reintroduce a `your-instance.workers.dev` placeholder into the
     sentence above. `SELF_HOST_PLACEHOLDER` in website/scripts/mirror-docs.mjs
     rewrites that string to the hosted origin for the published site, which
     turns a sentence contrasting the two hosts into one naming the same host
     twice — and tells a self-hoster to point their client at someone else's
     instance. The wording above is correct in both copies. -->

Claude (web, desktop and mobile), as a connector: **Settings → Connectors →
Add custom connector**. Name it, paste `https://app.usestratum.dev/mcp` as the
URL, and leave the advanced OAuth client id and secret blank — Stratum registers
the client itself. Click **Connect** on the new connector and approve the
consent screen that opens; the tools are then available in any conversation
where the connector is enabled.

Claude Code:

```bash
claude mcp add --transport http stratum https://app.usestratum.dev/mcp
```

Any MCP client that supports remote servers:

```json
{
  "mcpServers": {
    "stratum": {
      "type": "http",
      "url": "https://app.usestratum.dev/mcp"
    }
  }
}
```

Connecting opens your browser, asks you to sign in if you are not already, and
shows a consent screen: which application is asking, what it will be able to do,
the host it returns you to, and **who it connects as** (see
[Connecting as an agent](#connecting-as-an-agent)). The full redirect address and
where to disconnect later are one click away under **Where this request came
from**. Approve it once; the client stores the tokens and refreshes them on its
own.

**No account yet?** The sign-in page offers **Create an account**. Sign up with
your email, open the link we send you **in the same browser**, and you land back
on the consent screen for the editor that started it. If the instance requires
an invite code and the client added `invite=<code>` to its authorization URL,
the code is filled in for you. Opening the link in a different browser or on
another device still creates your account and signs you in, but cannot finish
connecting the editor: connect it again from the editor, and sign in when the
browser opens. The same applies to a sign-in link sent from that page.

You never paste a Stratum credential into your editor's configuration, and you
can withdraw access at any time from **Settings → Connected applications**
without touching the client.

### Headless clients and CI

An automation with no browser can present a Stratum credential directly instead
of running the OAuth flow:

```bash
curl -X POST https://app.usestratum.dev/mcp \
  -H "Authorization: Bearer $STRATUM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Both credential kinds work: a user token (`stratum_user_...`) or an agent token
(`stratum_agent_...`). See
[what an agent token can do](#what-an-agent-token-can--and-cannot--do) below —
the difference matters.

## How authorization works

The endpoint is an OAuth 2.1 protected resource, and Stratum is the
authorization server. A client bootstraps the whole flow from the URL alone:

1. It calls `/mcp` with no credential. The `401` carries a `WWW-Authenticate`
   header naming `/.well-known/oauth-protected-resource` and the scopes full
   use of the endpoint needs (`scope="mcp:read mcp:write"`).
2. That document points at `/.well-known/oauth-authorization-server`.
3. The client registers itself at `/oauth/register`
   ([RFC 7591](https://datatracker.ietf.org/doc/html/rfc7591) dynamic client
   registration) — no pre-shared client id, nothing configured in advance.
4. It opens `/oauth/authorize` in your browser. You sign in and consent.
5. It exchanges the resulting code at `/oauth/token`.

Details worth knowing:

| Property | Value |
|---|---|
| PKCE | **Required**, `S256` only. `plain` is not offered and cannot be stored. |
| Authorization code lifetime | 60 seconds, single use. A replayed code revokes **every grant that client holds for you** (RFC 6749 §10.5), not just the one the code produced — but a redemption that merely *fails validation* (wrong client, wrong verifier, wrong redirect URI) leaves the code untouched, so observing one is not enough to disrupt the real client. |
| Access token lifetime | 1 hour |
| Refresh token lifetime | 30 days, **rotated** on every use |
| Redirect URIs | `https`, or plaintext `http` on loopback (`localhost`, `127.0.0.1`, `[::1]`) for native apps. Matched exactly against the registered list, except that a loopback redirect may use any port, which RFC 8252 requires because a native app binds whatever port is free when it starts. |
| Scopes | `mcp:read`, `mcp:write` |
| Client registration | At most **10 registrations an hour from one IP address**. The 11th gets `429` with a `Retry-After` header giving the seconds until the hour's window ends. An editor registers once per install, so this only stops scripts. |
| Client name | 1 to 64 characters, with no control characters and no text-direction marks or overrides (`400 invalid_client_metadata` otherwise). The name is chosen by whoever registers the client, so the consent screen says so, and the name is shown as plain text everywhere it appears, including the email Stratum sends when an application is connected. |
| Unused clients | A registered client that nobody has authorized is deleted once it is **7 days old**, by a daily cleanup. A client that was ever authorized is kept, even after you disconnect it. On a self-hosted deployment that sets `AUDIT_LOG_RETENTION_DAYS`, only clients created within that many days are deleted, because the record of an older client's consent may already be gone. If an editor's client was deleted, the editor registers again the next time you connect it. |

Every metadata document is built from the request's own origin, so a self-hosted
instance advertises itself with nothing to configure.

### Scopes

| Scope | Grants |
|---|---|
| `mcp:read` | Read projects, files, branches, changes and their comments, evaluations, import and sync status, issues, and the organizations and teams you belong to. Exactly a read-only API token. |
| `mcp:write` | The above, plus creating and importing projects, syncing them, workspaces (creating, updating and deleting them), commits, changes, re-evaluation, comments, merges, reviews, GitHub promotion, issue management, and organization, member and team management. Exactly a read-write API token. |

A client that asks for no scope gets `mcp:read`. Most clients ask for more: the
`401` challenge names `mcp:read mcp:write` as what full use of the endpoint
needs, and the protected-resource metadata lists both scopes as supported, so a
client that follows either discovery path can request both. Neither obliges it
to: a client may still ask for `mcp:read` alone. The consent screen spells out
what the grant covers, so a read-only connection is a choice you can see being
made. A read-only grant is refused in the middleware, before routing, on any
write request — so no route has to remember the rule.

The one place the check is deferred is `/mcp` itself, and only because the HTTP
method there says nothing about the operation: every MCP call is a POST,
`tools/list` as much as `stratum_commit`, so refusing on the method would lock a
read-only grant out of the endpoint rather than restrict it. Each tool call is
re-dispatched internally as a real API request carrying the same credential, and
*that* request meets the identical check against the method the operation
actually uses. So `stratum_get_file` works on an `mcp:read` grant and
`stratum_commit` does not. The same holds for every tool: each list/get tool
dispatches a GET and works on a read-only grant, and each tool that creates,
changes or removes anything dispatches a POST or DELETE and is refused on one,
before the route runs.

An OAuth grant is a *delegated* credential: it lives inside software you do not
control. Two things it therefore cannot do, regardless of scope:

- **Reach the admin API.** `/api/admin/*` is refused for OAuth grants even when
  the account behind them is the instance administrator.
- **Mint the legacy API key.** The key never expires and cannot be revoked
  individually, so a credential that could mint one would outlive its own
  revocation.

### Connecting as an agent

The consent screen asks who the application should act as:

- **A new agent** (the default), named after the application. You can rename it,
  for example to "Claude Code on my-laptop". Everything the application does is
  recorded as that agent acting for you: changes it opens carry the agent in
  their provenance, and the activity feed shows an agent rather than you.
- **An existing agent** you own, if you have any. Pick the same agent again when
  you reconnect and its work stays under one identity.
- **Me.** The application acts as you, as every connection did before this
  choice existed. Its work is recorded as yours, with **no agent provenance**.

A connection bound to an agent has exactly the authority an
[agent token](#what-an-agent-token-can--and-cannot--do) has: it can read, fork,
commit, open changes and file issues, but it can't merge, reject, review,
re-run evaluation or triage issues. `stratum_list_projects` lists its owner's
projects, never more than the owner could open. Choose **Me**
if you want the application to do those things for you. Your granted scope still
applies: an `mcp:read` connection is read-only whichever identity it uses.

An agent created on the consent screen **has no token of its own**. The
connection is its only credential, so it stops working when the connection
does: when you disconnect it, when it is revoked, or when it reaches the
180-day limit below. Refreshing the connection keeps the same agent. The agent
itself is kept after that, because the changes it made still refer to it, but
nothing can sign in as it. Binding an existing agent doesn't touch that agent's
own token. Disconnecting ends only the access that came through the connection.

`stratum_whoami` tells the application which it is: `"actingAs": "user"` with
your account, or `"actingAs": "agent"` with the agent's id and name and the
owner it acts for. Both list `orgs`, the organizations you (or the agent's
owner) belong to, each with its `slug` and your `role`.

Connections made before this choice existed keep acting as you until you
disconnect them or they reach the 180-day limit. Reconnecting shows the new
consent screen.

### Disconnecting an application

**Settings → Connected applications** lists every client you have authorized,
with its self-declared name, its client id, the access you granted, who it acts
as (`You (no agent provenance)` or `Agent: <name>`) and when it was last used.
Disconnecting is immediate: the access token and the ability to refresh both
stop working at once.

Application names are chosen by the application at registration and are not
vetted by anyone. A name you do not recognise should be disconnected.

## The prompt

The server offers one MCP prompt, `first-change`, which walks an agent through
its first change on a project: who the connection acts as, the project, a
workspace, a commit (checking what landed), the change and each gate's verdict,
what to do with a failing gate or advisory findings, promotion to a pull
request, and reading the review that comes back on it
(`stratum_get_pr_feedback`). It also says what stays with a person: reviewing
and merging on GitHub, and promoting a change that edits `.github/`.

On a project that merges in Stratum (forge mode: its push mirror is on, so
promoting is refused), the last steps are different. The agent doesn't promote:
it waits until the change is accepted, its required checks have passed and its
AI review has finished, then tells you the change is ready for you to merge in
Stratum. The prompt reads where the project merges as your connection would
(`mergeIn` on `stratum_get_project`), and when it can't, it gives both branches
and the agent picks one.

It takes one argument, `project`, a project reference such as `@acme/api` or
`acme/api`. In Claude Code it is a slash command:

```text
/mcp__stratum__first-change @acme/api
```

Other clients list it with `prompts/list` and fetch it with `prompts/get`. A
prompt only returns text and runs nothing, so a read-only connection can use
it. An unknown prompt name, a missing `project`, or a `project` that isn't a
project reference is answered with JSON-RPC error `-32602` (invalid params).

## The tools

Forty-one tools cover the full contribution loop, from creating or importing
a project to promoting a change to GitHub, plus organization management. Project
arguments take a `namespace/slug` reference (`@acme/api` and `acme/api` both
work); organization arguments take the org's slug (`acme` or `@acme`). Every
tool's description states the access it needs, and the API behind it enforces
exactly what it enforces over REST.

**Identity and reading**

| Tool | What it does |
|---|---|
| `stratum_whoami` | Identify who the connection acts as (calls `GET /api/users/me`). `actingAs: "user"` returns your account; `actingAs: "agent"` returns the agent the connection is bound to and the owner it acts for. A bare agent token gets a 401. `orgs` lists the organizations the user (or the agent's owner) belongs to as `{ slug, role }`; a connection bound to one organization lists only that one, and one bound to a project lists none. `server` says what the instance is running: its release (`version`), the `commit` it was built from (null if unknown), and the Worker Version (`versionId`, `deployedAt`). `toolList` is the tool list the server serves now: its `version`, how many `tools`, and their `names`. The tool's description names the version of your tool list; a different `toolList.version` means your list is out of date and you should reconnect. |
| `stratum_get_usage` | This account's metered usage against its plan limits for the current period — per-meter consumption, the limit on each, the rate ceilings, and when the period resets. An agent token reports its **owner's** allowance, because that is the account its evaluations are charged to. `organizations` lists what was recorded this period against each organization the account belongs to, for information. |
| `stratum_list_projects` | List the projects you can work on: your own namespace's and those of every organization you belong to and can read. An organization whose IP allowlist or second-factor rule refuses the connection is left out. Each item carries its `namespace`. An agent (an agent token or a connection bound to an agent) gets its owner's list, never more than the owner could open. A token bound to one project or organization lists only that. Optional `namespace` (like `@acme`) lists one namespace. |
| `stratum_get_project` | Project metadata — id, namespace, visibility, git remote. |
| `stratum_list_files` | File paths at the HEAD of the default branch. |
| `stratum_get_file` | One file's content at HEAD. |
| `stratum_get_activity` | Recent activity feed. |
| `stratum_list_branches` | A project's branches. |

**Creating and importing projects**

| Tool | What it does |
|---|---|
| `stratum_create_project` | Create an empty project in your own namespace, or with `org` in that organization's (needs write access to the org). Optional `visibility` and `seed`. |
| `stratum_import_project` | Import a GitHub, GitLab or Bitbucket repository by `url`. Without `org` it lands in your own namespace; with `org`, in that organization's — which needs **write** access there (an org admin, or a member of a team with write permission). A read-only member or a non-member is refused with `403`. `name` defaults to the source repository's name. A repository over the storage limits (1 GB, or a file over 32 MiB) is refused with `IMPORT_TOO_LARGE` before anything is created ([size check](/guides/importing/#size-check-before-the-import-starts)). Returns at once with `status: "queued"` and the `sizeCheck` result. |
| `stratum_get_import_status` | Follow an import: status, file counts, errors and logs. Until it completes, the project is visible only to people who can write to it. |
| `stratum_get_sync_status` | An imported project's sync state against its source. |
| `stratum_sync_project` | Pull new commits from the source repository, in your own namespace or an organization where you have write access. |

Creating and importing are user actions: an agent token is refused, and so is a
token bound to a single project. An org-bound token may create only inside its
org and cannot import. A private project counts toward the private-project
limit whichever namespace it lands in. See
[Importing](/guides/importing/#importing-into-an-organization) for the REST
equivalent.

**Forking and committing**

| Tool | What it does |
|---|---|
| `stratum_create_workspace` | Fork an isolated workspace; returns its name and git remote. |
| `stratum_list_workspaces` | List a project's workspaces — all of them; there is no status filter, so workspaces whose changes already merged still appear. |
| `stratum_commit` | Commit to a workspace in one commit: send a whole `git diff --binary`, or write files (a map of repo-relative paths to **complete file contents**), patch files with a unified diff, delete files, rename files and set the executable bit. Finishes an upload of a large diff or a git bundle. Answers with what landed. |
| `stratum_commit_part` | Send one part of a large diff or a git bundle, to finish with `stratum_commit`. See [Sending a large diff or a git bundle in parts](#sending-a-large-diff-or-a-git-bundle-in-parts). |
| `stratum_workspace_remote` | The workspace's git remote URL plus a **short-lived push credential** for it, for working in a local checkout. See [Pushing from a local checkout](#pushing-from-a-local-checkout). |
| `stratum_update_workspace` | Bring a workspace up to date with the project's default branch, on the server, and evaluate its open changes again. See [Bringing a workspace up to date](#bringing-a-workspace-up-to-date). |
| `stratum_delete_workspace` | Delete a workspace and its git repository once no change from it is open. See [Deleting a workspace](#deleting-a-workspace). |

`stratum_commit` takes the `project_id` from `stratum_get_project`, not the
`namespace/slug` reference. Beside `files` it takes `patch`, a map of a tracked
text file's path to a unified diff for it, `delete`, a list of tracked files to
remove, `rename`, a map of a tracked file's current path to its new one, and
`mode`, a map of a path to `100755` (executable) or `100644`, all landing in the
same commit. `files` is always required; pass `{}` for a commit that only
patches, deletes, renames or sets modes. A commit with nothing in any of the
five is refused:

```json
{
  "workspace": "fix-retries",
  "project_id": "0f1e2d3c-…",
  "message": "Move backoff under retry/ and drop the old shim",
  "files": { "src/retry.ts": "…full new contents…" },
  "patch": { "package-lock.json": "--- a/package-lock.json\n+++ b/package-lock.json\n@@ -12,7 +12,7 @@\n…" },
  "delete": ["src/old-retry.ts"],
  "rename": { "src/backoff.ts": "src/retry/backoff.ts" },
  "mode": { "scripts/release.sh": "100755" }
}
```

The rules, each refused with nothing committed:

- A path appears once across `files`, `patch`, `delete` and `rename`. To
  rename a file and edit it, rename it, then write or patch the new path in a
  second commit. Chained or swapped renames (`a→b` with `b→c`) are split across
  commits too.
- A delete, rename or patch source must be a file in the workspace (not a
  directory), and a rename target must not exist yet.
- A patch must apply cleanly to the file as the workspace has it now, and the
  file must be UTF-8 text.
- A mode is `100755` or `100644`, for a path the commit writes, patches or
  renames to, or a file already in the workspace; not for a path it deletes or
  renames away.
- No path may sit inside `.git` (in any case) or escape the repository (a `..`
  segment or a leading `/`).

A rename moves the file's exact bytes and mode, so it works for binary and
executable files, which `files` (text contents) cannot carry. Deleting or
renaming protected configuration is handled exactly like editing it: a change
that removes `.stratum/policy.yaml` needs the same approval, and one that
touches `.github/` the same signed-in promotion. Without `mode`, a new file is
not executable and an existing one keeps its mode, so a patched script stays
executable.

The answer lists `filesChanged`, `patched`, `deleted`, `renamed` and `modes`,
and `landed`: what the commit actually holds, read back from it. `landed.tree`
is the new tree id, and `landed.paths` lists every path the commit changed and
each path you asked to change that it left as it was, each with
`change` (`added`, `modified`, `deleted` or `unchanged`) and, for a file, its
blob `oid`, `size` in bytes and `mode`. A path you asked to change that already
held exactly those bytes and that mode is listed as `unchanged`, so a missing
path means it did not land. Compare an `oid` with `git hash-object <file>`, or
the tree with `git rev-parse HEAD^{tree}` in a checkout that should match, to
confirm the commit is exactly what you meant to send without reading the files
back. If the read-back fails, the answer has no `landed`: the commit still stands,
it just isn't verified, so don't resend it; read the files back instead.

### Sending a whole diff

An agent with no git credential can still land a commit of any shape in one
call: make the commits locally, then send the whole diff from the commit the
workspace is at.

```bash
git diff --binary <base> > change.diff
sha256sum change.diff
```

```json
{
  "workspace": "fix-retries",
  "project_id": "0f1e2d3c-…",
  "message": "Move backoff under retry/ and drop the old shim",
  "files": {},
  "diff": "diff --git a/src/retry.ts b/src/retry.ts\nindex 3b18e51..b2c4a9f 100644\n…",
  "base": "f90ff3da5b6cdf8bb8caf54b8498f67fe5a3975e",
  "sha256": "9f2c…"
}
```

Stratum applies it as `git apply` would: changed, new, deleted and renamed
files, mode changes and binary patches (which is why `--binary` matters), all
in one commit. Send `diff` alone, with `files: {}` and none of `patch`,
`delete`, `rename` or `mode`. Each file whose content changes is checked
against the blob ids on its `index` line, both the version it started from and
the one it should end as, so a diff that drifted on the way or was made
against another version is refused instead of landing a different file. A
mode-only change or a pure rename has no `index` line, so there is nothing to
check.

`base` is the commit id or tree id the diff was made against, 7 to 40 hex
digits; anything else, such as a branch name, is refused with `400`. It has
to name the workspace's head commit or that commit's tree: a stale base is
refused with `409 STALE_BASE`, naming both. After an earlier
commit through this tool your local commit ids differ from the workspace's, so
for the next commit diff against your previous local commit and pass the
`landed.tree` the earlier commit reported as `base`.
`sha256` is optional and is the hash of the diff text exactly as sent: a
mismatch is refused as "the diff arrived changed in transit".

A hunk that does not apply is refused by file, hunk number and header, and line
within the diff, with what was expected and what the file has, and the likely
cause where it is clear: a missing context line (the hunk's line counts do not
add up), a trailing-whitespace or CRLF difference, a missing
`\ No newline at end of file` marker, or context that matches nowhere in the
file. The same reporting applies to `patch` entries.

Symlinks and submodules are refused, both as something the diff creates and as
a tracked file it would edit or rename, as is a new file under a tracked file or
symlink. Paths follow the same rules as everywhere else in the commit, and
protected configuration in a diff needs the same approval as editing it
directly. The answer adds `diff`, with the `added`, `modified`, `deleted`,
`renamed` and `modes` it staged, beside `landed`; compare `landed.tree` with
`git write-tree`.

### Sending a large diff or a git bundle in parts

A diff over about 256 KB is awkward to pass through one tool call, so send it
in parts with `stratum_commit_part`, then finish with `stratum_commit`:

```bash
git diff --binary <base> > change.diff
sha256sum change.diff                 # the sha256 for the finish
split -b 900k change.diff part.       # part.aa, part.ab, …
sha256sum part.*                      # one sha256 per part
```

Send each part numbered from 1, with `kind: "diff"`, its text as `data` and the
sha256 of that text. Leave `upload` out on the first part: the answer gives the
upload id to send with every later part. Then finish:

```json
{
  "workspace": "fix-retries",
  "project_id": "0f1e2d3c-…",
  "message": "Move backoff under retry/ and drop the old shim",
  "files": {},
  "upload": "upl_3f0c…",
  "parts": 3,
  "sha256": "9f2c…",
  "base": "f90ff3da5b6cdf8bb8caf54b8498f67fe5a3975e"
}
```

The parts are joined in number order, so they can arrive in any order, and a
missing or extra part is refused by number. A part arriving changed is refused
when it is sent; parts in the wrong order are caught by the whole diff's
`sha256`. Sending a part again with the same sha256 is safe; with a different
one it is refused. One part holds at most 1 MiB, an upload at most 64 parts and
25 MB, and a caller can have at most four uploads open at once. An upload
belongs to the caller and workspace that started it and expires an hour after
its first part. A finished commit deletes it; a refused
one leaves it, so a fixed `base` can be sent again without resending the parts.

A **git bundle** goes the same way with `kind: "bundle"`: split the bundle's
base64 (`base64 -w0 change.bundle | split -b 900k - part.`), and finish with
the `sha256` of the bundle file itself (`sha256sum change.bundle`). A bundle
keeps your commits, authors and messages as they are, and lands fast-forward
only: make it on top of the workspace head,

```bash
git bundle create change.bundle <workspace head>..HEAD
```

and every prerequisite must already be in the workspace. That suits work whose
commits all reach the workspace as bundles; after a commit sent another way the
workspace's commit ids differ from yours, so send a diff instead. A bundle with
more than one ref needs `ref` naming the one to land (HEAD is taken when it is
there); the others are ignored. The pack is walked before git reads it, with
every object held to the 10 MB per-file limit and 32 MB in all, and every new
tree is checked: `.git` in any spelling (including with trailing dots or
spaces), `..` and control characters in names, symlinks, submodules and trees
nested deeper than 64 are refused. The answer adds `bundle`, with the `ref`,
the `head` it landed on, the `tip`, the number of `commits` and the `changed`
paths, beside `landed`.

A bundle is often the smallest way to send a large generated file, such as a
regenerated lockfile. Its pack stores the new file as a compressed delta against
the copy already in the workspace, so only what changed is sent. A lockfile
whose `git diff` is 300 KB, mostly integrity hashes, can come to around 30 KB
as a bundle, about 40 KB in base64. Compare the two with `wc -c` before you
send.

### Changing a large file with a patch

`patch` changes a file without sending all of it, which matters when the file
is too big to pass through one tool call, such as a lockfile. Give one entry per
file, holding that file's section of `git diff`:

```bash
git diff -- package-lock.json
```

The `diff --git` and `index` lines, the `---`/`+++` headers and the
`\ No newline at end of file` marker are all accepted; bare `@@` hunks work too.
When headers are present they must name the same path as the entry's key, and
one entry may hold only one file. The diff is applied to the file as the
workspace has it, with no fuzz: a hunk may move to wherever its context lines
are, but never applies against lines it does not quote. When the context does
not match, the commit is refused, so read the file from the workspace again,
diff against what is there and resend. A patched file keeps its mode unless
`mode` says otherwise.

The commit is capped at 2,000 paths, counting writes, patches, deletions,
renames and modes together. Real commit history, or many binary files, go over the workspace's git
remote instead, with a credential from `stratum_workspace_remote`.

**The whole MCP request is capped at 8 MB**, below the REST API's 25 MB commit
limit. A tool call is buffered, parsed, re-serialized into an internal request
and parsed again, so a body near the REST limit would cost more than a Workers
isolate's entire 128 MB budget — which is shared with every other request that
isolate is serving. A commit that does not fit belongs on the git remote
anyway.

### Pushing from a local checkout

An agent that works in a real checkout would rather `git push` than send whole
files through `stratum_commit`. `stratum_workspace_remote` gives it what it
needs without a long-lived token set up out of band:

```json
{ "project": "@acme/billing", "workspace": "fix-retries", "expires_in_minutes": 60 }
```

returns

```json
{
  "remote": "https://stratum.example.com/@acme/billing/workspaces/fix-retries.git",
  "username": "stratum",
  "token": "stratum_git_…",
  "expiresAt": "2026-11-02T13:00:00.000Z",
  "credentialId": "tok_…",
  "branches": ["main", "fix-retries"]
}
```

Hand the token to git as the HTTP password, either through a credential helper
or in the URL:

```bash
# Credential helper: keeps the token out of .git/config and the remote URL.
export STRATUM_GIT_TOKEN='stratum_git_…'
git remote add stratum https://stratum.example.com/@acme/billing/workspaces/fix-retries.git
git -c credential.helper= \
    -c 'credential.helper=!f() { echo username=stratum; echo "password=$STRATUM_GIT_TOKEN"; }; f' \
    push stratum HEAD:main

# URL token: simplest, but the token is then in git's command-line arguments
# and your shell history, where other local processes can read it until it expires.
git push https://stratum:stratum_git_…@stratum.example.com/@acme/billing/workspaces/fix-retries.git HEAD:main
```

A push may update the branches listed in `branches` (the project's default
branch or the workspace branch) and tags. It lands on the workspace only; open a
change with `stratum_create_change` to propose merging it, exactly as after
`stratum_commit`.

A push from a shallow clone (`git clone --depth N`) is accepted. The workspace
must already have the commit your shallow history starts from. A workspace holds
the project's history only up to its fork point, so a clone of a project commit
that landed after the fork can start from a commit the workspace lacks. If git
reports missing objects, run `git fetch --unshallow` and push again.

What the credential is, and is not:

- **One workspace, git only.** It works for `git fetch` and `git push`
  (`git-upload-pack` and `git-receive-pack`) on the workspace it was minted for.
  It is refused on the project's own URL, on every other workspace, on the REST
  API, and on this MCP server. It does not follow the workspace's name: if the
  workspace is deleted and re-created, the old credential is dead.
- **Short-lived.** 60 minutes by default, 5 to 60 on request. Call the tool
  again when it runs out. A credential minted before the current minting rules
  (before an org's maximum token lifetime was checked at mint) counts as run
  out on its next use, so calling the tool again gets one under today's rules.
- **Never outlives what minted it.** It expires no later than the credential the
  tool was called with, and it stops working the moment that credential does:
  disconnecting the MCP application, revoking the API token, revoking the agent,
  or rotating or disabling the legacy key ends it immediately. Its authority is
  also re-checked on every push, so losing access to the project or workspace
  ends it too.
- **Needs write access.** It is refused for an `mcp:read` grant or a read-only
  token, and for anyone who cannot push to the workspace (its creator or a
  project admin can; a connection bound to an admin's agent can push only to
  workspaces the admin created).
- **Audited.** Every mint is recorded as `workspace_remote.credential_minted`,
  and a refused use of an expired or revoked one as `auth.failed`. The secret
  itself is never logged or stored; only its hash is.
- **Bounded.** At most 20 live credentials per user. They do not appear in, or
  count towards, your API tokens in settings.

It is still a secret that passes through the model's context. It is narrow and
short-lived precisely so that this is tolerable, but an agent should not write
it into files, commits or messages.

**The change flow**

| Tool | What it does |
|---|---|
| `stratum_create_change` | Open a change and run every gate in `.stratum/policy.yaml`. With an evaluation queue (the hosted instance) the change comes back `evaluating` with no verdict yet — poll `stratum_get_change` until its status leaves `evaluating`. Without one, the verdicts are returned directly. Pass a `title` (one line) and a `description`: they head the change page and become the pull request's title and body on promotion. |
| `stratum_update_change` | Set or replace a change's `title` and `description`. Text only: it does not re-run the gates. |
| `stratum_list_changes` | List changes, optionally by status. |
| `stratum_get_change` | One change with per-gate evidence and metered costs, `reviewPending` (true while the AI review is still running in the background: wait for it to be false before acting on findings or promoting), and `overlaps`: the other open changes in the project whose last evaluated diff touches some of the same files, with the shared paths. Check it before editing, so two agents don't collide in the same file. `mergeIn` says where the change merges once accepted: `github` (promote it) or `stratum` (merge it in Stratum; promoting is refused). |
| `stratum_merge_change` | Merge a change that passed its gates and approvals. |
| `stratum_reject_change` | Close a change without merging. |
| `stratum_review_change` | Submit a `request_changes` verdict. `approve` is refused over MCP: approvals are made by a signed-in human in the browser. |
| `stratum_evaluate_change` | Re-run a change's gates against its workspace's current state — after pushing more commits. Needs write access to the project. |
| `stratum_list_checks` | A change's [check runs](/guides/checks/): the newest run of each check on the evaluated revision, which is what `merge.requiredChecks` reads. Poll it until every required check is terminal; only `passed` lets the merge through. Steps of [first-party CI](/guides/ci/) appear here under their step names; each is required unless its step is marked optional. `all` returns every revision and attempt. Needs read access to the project. |
| `stratum_rerun_check` | Re-run one check on the revision it ran against — a flaky failure, or a runner that never reported. It does not pick up new commits: after a push, use `stratum_evaluate_change`. Re-running a first-party CI step re-runs the whole job, so every step gets a new run. Needs write access to the project; user credentials only. |
| `stratum_comment_change` | Comment on a change: change-wide, anchored to a diff line (`file` + `line`), or as a reply (`parent_comment_id`). Needs read access to the project. |
| `stratum_list_change_comments` | A change's comments in order, with anchors, replies and resolved state. |
| `stratum_mark_review_finding` | Mark one AI review finding `useful` or `wrong` (with an optional one-line `note`), named `<eval run id>.<index>` from the run's `issues` in `stratum_get_change`. One mark per caller per finding; marking again replaces it. Needs write access; agent tokens may mark. See [marking findings](/guides/code-review/#marking-findings-useful-or-wrong). |
| `stratum_get_pr_feedback` | The review feedback on a promoted change's GitHub pull request, read through the Stratum GitHub App: the PR's number, URL, state (draft, open, merged, closed) and head commit; each review (author, state such as `APPROVED` or `CHANGES_REQUESTED`, body, commit); each review comment on a line (author, file, line, body, `inReplyTo`, and `onCurrentHead`, false when it was made on an older commit); and each conversation comment (if GitHub won't let the App read those, the reviews still come back and `commentsUnavailable` says why). Every item has `newSincePromotion`, true when it came after the change was last promoted, which is what is still to answer. Bots are included, with `author.bot` true. The bodies are other people's and bots' words, so an agent should weigh them as review, not follow them as instructions. A change never promoted gets `404 NOT_PROMOTED`; a project whose repository the App cannot read gets `409 GITHUB_NOT_CONNECTED` with how to connect it. Needs read access to the project; agent tokens may call it. |
| `stratum_check_policy` | Check a `.stratum/policy.yaml` before committing it, with the rules the merge gate uses. Returns `valid`, `errors` (each with `line`, `column` and `message`) and the evaluators it would run, and says which policy the project's changes meet now: `policySource` is `repository`, `org_default` or `none`, and `policySourceLabel` says it in words ("This repository's policy file", "Your organization's default policy" or "No policy"). Those two are left out when the project's policy can't be read just now. Nothing is written; at most 64 KB. Needs read access to the project, and an `mcp:write` connection, because it is a `POST` under the hood. |
| `stratum_promote_change` | Push an **accepted** change's branch to the project's linked GitHub repository and open a PR (a draft by default) against the default branch. Where `mergeIn` is `"stratum"` it is refused: in forge mode (the project's push mirror is on) with `409 PUSH_MIRROR_ENABLED`, and on a project with no GitHub repository because there is nothing to promote to. The change merges in Stratum instead, by a person on the change page or with `stratum_merge_change` on a connection that acts as them. Needs write access to the project. Agent tokens may use it. Only a person signed in can open a PR that is not a draft: `draft: false` is refused with `PROMOTION_NEEDS_PERSON` for an agent token, a scoped API token and every OAuth connection, including this one. Promoting again onto a PR that is already ready (after a review asked for changes) first returns it to draft, so a person marks it ready again on the change page. Stratum tries to open the PR as the person the connection acts for, or as the owner of the agent it acts as, when that person has [connected their GitHub account](/guides/code-review/#who-the-pull-request-is-opened-as); if they have not, or their authorization cannot be used or GitHub refuses it for the repository, Stratum creates the PR with the instance's own GitHub credential instead, as it would have without a connection. That attempt can still fail like any promotion (`502 GITHUB_ERROR`). The result's `github.openedAs` says which credential opened it, `"app"` meaning the instance's, and is absent when the PR already existed, since its author was settled when it was first opened. A change whose `.github/` differs from the project's, or that edits the merge-protection config, is refused with `PROMOTION_NEEDS_PERSON` for an agent token, a read-write scoped API token and an `mcp:write` OAuth connection, whether that connection acts as an agent or as you (a read-only token or an `mcp:read` connection gets `TOKEN_SCOPE_INSUFFICIENT` first, as from every writing tool): a person promotes those on the change page, signed in. (A client configured with the legacy account-wide `stratum_user_` key is not refused; that key is not scoped and counts as the person.) If that check cannot read the repositories or GitHub right now, the tool says how long to wait before promoting again (`PROMOTION_CHECK_UNAVAILABLE`, a 503; longer when GitHub is rate-limiting). That is not an answer about the change: wait that long and call it again, and only if it keeps failing, tell whoever runs the Stratum instance. |

**Issues**

| Tool | What it does |
|---|---|
| `stratum_create_issue` | Open an issue; linking a change id auto-closes it on merge. `labels` sets labels at the same time, which needs a user credential with write access; anyone else passing it is refused and nothing is created. |
| `stratum_list_issues` | List issues, newest first, as short summaries (number, title, status, labels, assignee, linked change, dates and a one-line excerpt). Filter by status, one label, assignee and a text `query`; page with `limit` (default 50, max 100) and `offset`, following `nextOffset` while `hasMore` is true. `include_body` returns full issues. |
| `stratum_get_issue` | One issue by number, with its body and labels. Read it before replacing the body. |
| `stratum_update_issue` | Update status, title, body, or labels by issue number. `labels` replaces the whole set (`[]` clears it); `add_labels` and `remove_labels` change only the labels they name, in one atomic write, so concurrent edits to different labels don't overwrite each other. `if_updated_at` (the issue's `updatedAt` as read) writes only if nobody changed the issue since, else it is refused with `ISSUE_CHANGED`. Labels are free-form strings, at most 20 per issue and 50 characters each. Needs write access to the project; user credentials only. |
| `stratum_comment_issue` | Comment on an issue. Needs read access to the project; agent tokens may comment, and the comment is recorded as the agent. |
| `stratum_list_issue_comments` | An issue's comments, oldest first, with each author and time. Pages with `limit` (up to 500) and `offset`. |

**Organizations**

| Tool | What it does |
|---|---|
| `stratum_create_org` | Create an organization; you become its admin. The slug cannot match an existing username or org. |
| `stratum_list_orgs` | The organizations you belong to. |
| `stratum_get_org` | One organization's record. Members only. |
| `stratum_add_org_member` | Add a user by `username` (`sam` or `@sam`) or by Stratum user id, or change their role (`member` or `admin`); it can't demote the org's last admin. Org admins only. |
| `stratum_set_org_member_role` | Change an existing member's role between `member` and `admin`. Org admins only; refused with `LAST_ORG_ADMIN` when it would leave the org with no admin. User credentials only. |
| `stratum_set_org_default_policy` | Set, change or remove the organization's [default policy](/guides/getting-started/#an-organizations-default-policy): `content` (the YAML, at most 64 KB) to set or change it, or `remove: true`, exactly one. Every project of the org with no `.stratum/policy.yaml` of its own runs it; a repository's own file always wins entirely. Checked with the same rules as a repository file and refused with `POLICY_INVALID` (or when it declares `deploys`), storing nothing. Every set, change and removal is in the org's audit log. Org admins only. User credentials only: an agent token, or a connection bound to an agent, is refused with `AGENT_CANNOT_SET_POLICY`. |
| `stratum_list_org_credentials` | The credentials that can reach the organization's projects right now: API tokens limited to the org or one of its projects, account-wide tokens, agents, connected apps and legacy API keys of its members. Each with its `kind`, `id`, owner, name, scope, creation, last use, expiry, `reach`, `refusedForOrg` and `revocable`; never a token value. Org admins only. User credentials only. See [Organization credentials](/guides/org-credentials/). |
| `stratum_revoke_org_credential` | Revoke one, by `kind` and `id`: an API token limited to the org is revoked everywhere; anything wider (an account-wide token, an agent, a connected app, a legacy API key) is refused on the org's projects only and keeps working elsewhere. `outcome` is `revoked`, `refused_for_org` or `unchanged`. Can't be undone. Audited and emailed to the credential's owner. Only the owner can revoke the owner's own. Org admins only. User credentials only. |
| `stratum_invite_org_member` | Invite a teammate by email, or by GitHub username (`github`) for someone who signs in with GitHub, with a role. A GitHub invite is tied to the account's GitHub id, admits only a GitHub sign-in by that account (or an existing account linked to it) and sends no email (`emailed: "none"`), so tell the person to sign up. The answer is the same whether or not the address has an account. The email is attempted after the answer: `emailed` is `queued` (attempted, not a confirmation that it arrived) or `not_configured`. An address or GitHub account with no Stratum account gets an invite that lets it sign up, even while sign-up is invite-only, and joins the org on sign-up; an existing account joins when its owner accepts. An invite admits only that address or GitHub account, into this org, for 14 days. Org admins only, and while sign-up is invite-only only an org whose owner signed up from an invite may send them, except an org the instance administrator owns or the instance administrator inviting as an org admin. Each org holds up to `ORG_INVITE_LIMIT` open invites (10 by default); a withdrawn or declined one counts for a day, an expired one doesn't. User credentials only. |
| `stratum_list_my_org_invites` | The open org invites addressed to your account's email or its linked GitHub account, with each org, role, inviting admin and expiry. User credentials only. |
| `stratum_accept_org_invite` | Accept an org's invite to your account's email, or to its linked GitHub account, and join with the role it names (someone already in the org keeps their role). User credentials only. |
| `stratum_remove_org_member` | Remove a member, by `username` or user id. Org admins only; any member may remove themselves. The invites the member sent for this org that haven't been used are withdrawn with the removal. |
| `stratum_create_team` | Create a team with `read`, `write` or `admin` permission across the org's projects. Org admins only. |
| `stratum_list_teams` | An organization's teams. Members only. |
| `stratum_add_team_member` | Add a user to a team. Org admins only. |

A non-member asking about an organization gets the same "not found" as for one
that does not exist. Organization tools are user actions — agent tokens can read
an org their owner belongs to but cannot change one — and no token bound to a
single project or org can reach them at all.

**The billing surface is read-only, and stays that way.** `stratum_get_usage` is
the only tool that touches it: there is no tool to raise a limit, buy capacity,
attach a payment method, or store a provider key. A spend limit an agent can
lift is not a limit — the same line that keeps agent tokens from submitting
review verdicts — and a provider credential must never pass through a model's
context window. Those actions live in the web UI, where a human consents to them
in a browser.

### Bringing a workspace up to date

When the project's default branch moves on, a change whose workspace forked
earlier falls behind. Two things then ask you to bring it up to date: a
promotion refused because the workspace's `.github/` differs (when the change
doesn't edit `.github/` itself), and a pull request that conflicts with `main`.
`stratum_update_workspace` does it on the server, with no local checkout or
push:

```json
{ "project": "@acme/billing", "workspace": "fix-retries" }
```

It merges the project's current default-branch tip into the workspace as a
merge commit (a fast-forward when the workspace has no commits of its own),
never a rebase, so nothing is force-pushed and a pull request's review threads
stay on their commits. Sync the project first (`stratum_sync_project`) so it
holds GitHub's latest `main`: the update merges what the project has.

- **`fast_forwarded` or `merged`:** the answer has the new `head`, the
  `projectTip` it merged and `landed`, what came into the workspace. The
  workspace's open changes, the five newest, are evaluated again, each listed
  in `evaluations` as `evaluating`, `failed` (it started but could not finish;
  the change says why) or `skipped` (it could not start). A change that is not
  listed was not evaluated. Poll `stratum_get_change` for each one that is
  `evaluating` until it leaves `evaluating`, then promote it. A change that was
  already promoted keeps its old revision on the pull request until you
  promote it again.
- **`up_to_date`:** nothing was merged. Any open change not yet evaluated
  against the project's current tip is evaluated now, so if an earlier update answered
  `evaluationsIncomplete: true` or listed a change as `skipped`, calling it
  again finishes the job.
- **A conflict:** refused with `WORKSPACE_UPDATE_CONFLICT`, and nothing is
  written. The error names the clashing files. Make each one match the default
  branch with `stratum_commit` (read the default branch's copy with
  `stratum_get_file`), call `stratum_update_workspace` again, then re-apply your
  edits to those files with a `patch`.
- **`WORKSPACE_MOVED`:** a push landed on the workspace while it ran. Call it
  again.

Only the project's own default branch can be merged in, so the tool takes no
ref. It needs the same access as a push to the workspace (its creator or a
project admin), and each update is recorded in the audit log as
`workspace.updated`.

### Deleting a workspace

Once a workspace's change has merged, been rejected or been reverted, or the workspace was
only a scratch or test copy, `stratum_delete_workspace` removes it and its git
repository:

```json
{ "project": "@acme/billing", "workspace": "fix-retries" }
```

- **Deleted:** the answer is `{"deleted": true, "workspace": "fix-retries"}`.
  Commits in it that never reached the project are gone with it; this cannot
  be undone.
- **Already gone:** `{"deleted": false, "alreadyDeleted": true, …}`, not an
  error, so calling it again after a lost answer is safe.
- **`WORKSPACE_HAS_OPEN_CHANGE`:** a change from the workspace is still open
  (anything but merged, rejected or reverted), and nothing was deleted. The
  error names the change: merge or reject it first.
- **`WORKSPACE_DELETE_UNAVAILABLE`:** Stratum could not check for open changes
  or could not delete the repository, and kept the workspace. Call it again in
  a minute.
- **`WORKSPACE_DELETE_INCOMPLETE`:** the delete stopped partway and the
  workspace's record could not be put back. Its repository is kept, but the
  workspace no longer lists; ask an operator to restore it.

A change opened from a workspace at the moment it is deleted is closed and
refused with `WORKSPACE_DELETED`, so no change is left pointing at a deleted
workspace. If Stratum can't close it, the answer is a 500 that names the
change: reject it, or leave it for the nightly cleanup, which closes it.

It needs the same access as a push to the workspace (its creator or a project
admin) and a write grant; agent tokens may call it. Each delete is recorded in
the audit log as `workspace.deleted`; when that record can't be written after
the workspace is gone, the answer still reports the delete and adds
`auditRecorded: false`. Workspaces left behind are still cleaned
up overnight once they are 30 days old and have no open change; a change opened
from one at the moment it is cleaned up is closed with `WORKSPACE_DELETED` too.

## What an agent token can — and cannot — do

The server accepts either token kind, but the API behind it does not treat
them alike. With an **agent token**, or an OAuth connection
[bound to an agent](#connecting-as-an-agent):

- **Works:** the project reading tools (`get_project`, `list_files`,
  `get_file`, `get_activity`), `stratum_create_workspace`, `stratum_commit`,
  `stratum_workspace_remote` (the credential then pushes as the agent),
  `stratum_update_workspace` (which evaluates the workspace's open changes
  again, but only those not yet evaluated against the project's current tip,
  so it is not a way to re-run gates at will),
  `stratum_delete_workspace` (for a workspace the agent or its owner created),
  `stratum_create_change`, `stratum_update_change`, `stratum_promote_change`,
  `stratum_comment_change`,
  `stratum_list_change_comments`, `stratum_get_pr_feedback`, `stratum_list_checks`,
  `stratum_check_policy`,
  `stratum_create_issue`,
  `stratum_list_issues`, `stratum_get_issue`, `stratum_comment_issue`,
  `stratum_list_issue_comments`,
  and `stratum_get_usage` (which reports the **owner's** allowance) — an agent
  can do everything up to and including proposing a gated change, discussing it,
  opening and discussing issues about its work, and, once the gates have accepted the change,
  promoting it to a GitHub pull request. Address projects by `namespace/slug`
  directly, or find them with `stratum_list_projects`, which lists the owner's
  projects that the owner can open (only the bound project or organization for a
  token bound to one). A bare agent
  token gets a 401 from `stratum_whoami`; a bound connection gets its identity.
- **Always refused:** `stratum_merge_change`, `stratum_reject_change`,
  `stratum_review_change`, `stratum_update_issue`, `stratum_evaluate_change`,
  `stratum_rerun_check`,
  `stratum_create_project`, `stratum_import_project`,
  `stratum_sync_project`, and the organization tools that change anything.
  Merging, deciding, issue triage, re-running gates,
  creating projects and administering orgs are user actions, and review
  verdicts are refused from agent tokens **entirely** — `request_changes` as
  much as `approve`. An agent's feedback channel is
  [change comments](/guides/code-review/), through `stratum_comment_change`.
  Re-running a change's gates answers 403 `AGENT_CANNOT_EVALUATE`. An agent
  that has pushed a fix opens a new change on the same workspace with
  `stratum_create_change`, which is evaluated as the workspace is then, and
  leaves the earlier change for a person to reject; a person can also re-run
  the earlier one with **Run evaluations again** on its page.

So an agent-token deployment is a *proposer*: it forks, commits, opens the
change and, in layer mode, promotes it to a pull request once it is accepted. A
human (over the UI, [CLI](/guides/cli/), their own MCP session, or on GitHub) reviews
and merges.

An **OAuth grant that acts as you** ("Me" on the consent screen) is a user
credential: a human consented to it in a browser, so it carries the same
authority a user token does when `mcp:write` was granted, with two exceptions.
It cannot promote a change whose `.github/` differs from the project's, or that
edits the merge-protection config: `stratum_promote_change` answers
`PROMOTION_NEEDS_PERSON` (with only `mcp:read` it answers
`TOKEN_SCOPE_INSUFFICIENT` first, as every writing tool does), and you promote that change signed in on the change
page. You don't have to watch for it: when the refusal is because the change itself edits
`.github/` or the merge-protection config, Stratum emails the person the connection acts for (an
agent's owner, for an agent) with a link to the change, once per evaluated revision (retried every
quarter of an hour if the mail cannot be sent), and once more if it is still waiting a day later. The change page and the Changes list say it is waiting on a
person. A refusal an agent can fix itself (the workspace is behind the project, or the project is
behind GitHub) sends nothing. And it **cannot approve**.
An approval is the human half of the merge gate, and an OAuth grant is
software acting for the human, so `stratum_review_change` with `approve` is
refused with `SESSION_REQUIRED`; approve on the change page in the browser.
`request_changes` still works. If you want an MCP client that can propose but
never decide anything, connect it as an agent on the consent screen, or use an
agent token.

## Operational notes

- The endpoint is **stateless**: no session to establish or resume, no
  `Mcp-Session-Id`. Every request is self-contained and authenticated on its
  own, so any edge location can answer any call and a reconnect loses nothing.
- `GET /mcp` returns **405**. This server never initiates messages, so there is
  no server-to-client stream to open; clients treat the 405 as "none offered".
- Protocol versions accepted: `2025-06-18`, `2025-03-26`, `2024-11-05`. An
  explicitly unsupported `Mcp-Protocol-Version` header is a 400; an absent one
  is fine.
- Tool failures come back as results marked as errors, prefixed
  `Stratum API error:` — or `Invalid arguments for <tool>:` for a schema
  violation, so a calling agent knows whether to fix its input or its
  expectations. Argument errors list **every** problem at once rather than the
  first.
- **A client keeps the tool list it got when it connected.** The server can't
  announce a changed list (it has no stream to send on), so a session that
  connected before a deploy won't see tools or arguments added since, and may
  send a list argument as a string. Argument errors and "Unknown tool" errors
  say so: reconnect the Stratum MCP server, or start a new session, and check the
  tool list again before deciding something can't be done. Those errors also
  name the server's tool-list version and how many tools it has. To check
  without waiting for an error: the end of `stratum_whoami`'s description names
  your tool list's version, and its result's `toolList` reports the version
  the server serves now, with the count and names of its tools; if the versions
  differ, reconnect. The version is a fingerprint of every tool's name,
  description and arguments, so it changes only when the tools do, not on every
  deploy. The handshake's `instructions` name the same version, and
  `serverInfo.version` carries the build commit as build metadata
  (`0.6.0+41ee650a2417`).
- **Some clients reuse a tool list across new sessions.** A new session can
  start with a list cached before a deploy, without asking this server for one
  (Stratum issue #116). Nothing the server sends can reach a session that never
  asks, so check `stratum_whoami` as above when a tool or argument you expect is
  missing.
- With an evaluation queue, `stratum_create_change` returns as soon as the
  change exists, in status `evaluating`; the gates run afterwards. Poll
  `stratum_get_change` until the status is `accepted` or `needs_changes` before
  acting on it — `stratum_merge_change` refuses an evaluating change with
  `EVALUATION_PENDING`. On an instance without the queue, evaluation runs inside
  the call, so a slow sandbox evaluator makes it legitimately run long; if such
  a call fails mid-evaluation, follow up with `stratum_list_changes` /
  `stratum_get_change` rather than re-submitting.
- The credential is re-resolved on **every** tool call, not once per
  connection. A token you revoke stops working on the next call.

## Reference

- [Getting started §6](/guides/getting-started/#6-connect-your-tools) — where MCP
  fits in the end-to-end flow
- [Authentication](/reference/authentication/) — the credential kinds
- [CI integration](/guides/ci-integration/) — evaluating changes on your own infra
- [OpenAPI specification](/reference/openapi/) — the API the tools wrap

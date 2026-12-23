---
title: "The Stratum CLI"
description: "Install and use @stratum-eng/cli — projects, workspaces, commits, and the change flow from the terminal."
editUrl: "https://github.com/stratum-eng/stratum/edit/main/docs/user-guide/cli.md"
---

`@stratum-eng/cli` puts the change flow in the terminal: projects, workspaces,
commits, evaluation-gated changes, reviews, and issues, each command a thin
wrapper over the [REST API](/reference/endpoints/). It is built for humans
and shell scripts; agents are usually better served by the
[MCP server](/guides/mcp/), which speaks the same surface over a protocol editors and
agent frameworks already understand.

## Installation

The package is **not yet published to npm** — install it from the `cli/`
directory of the repository (Node 20+):

```bash
git clone https://github.com/stratum-eng/stratum.git
cd stratum/cli
npm install && npm run build
npm link          # puts the `stratum` binary on your PATH
```

## Authentication

```bash
stratum login
```

That is the whole thing: `login` opens your browser, you approve the CLI on
Stratum's consent screen, and the tokens land in `~/.stratum/config.json`.
There is no token to create by hand and none to paste.

Under the hood it is the OAuth 2.1 authorization-code flow that native apps
use (RFC 8252): the CLI registers itself as a public client
([RFC 7591](https://datatracker.ietf.org/doc/html/rfc7591)), proves possession of the code with
PKCE, and receives the redirect on a loopback listener bound to an ephemeral
port on `127.0.0.1`. Nothing is minted that you have to store, and the grant
shows up under **Settings → Connected applications** alongside your editors,
where it can be revoked like any other.

The **granted** scope is printed at login and by `stratum status`, so a grant
narrower than you asked for is visible immediately rather than at the first
write that fails. By default the session is read **and** write, because most
commands write. For a session that cannot change anything:

```bash
stratum login --read-only
```

Sign out, which asks the host to revoke the grant and then clears the local
credential — and still clears it locally if the host is unreachable:

```bash
stratum logout
```

`logout` reports that the revocation request was *delivered*, not that the grant
is gone: [RFC 7009 §2.2](https://datatracker.ietf.org/doc/html/rfc7009#section-2.2)
has the server answer `200` whether or not anything matched. To confirm, check
**Settings → Connected applications**.

### Headless: CI, containers, and anywhere without a browser

Without a terminal, `stratum login` refuses rather than opening a browser nobody
can see. Two options:

```bash
stratum login --host https://app.usestratum.dev --key stratum_user_xxxxx
```

or set `STRATUM_HOST` and `STRATUM_API_KEY`, which override the config file.
`STRATUM_API_KEY` overrides on its own; `STRATUM_HOST` on its own retargets a
stored **API token** only. With a browser session it is refused, because an
OAuth grant belongs to the server that issued it and is worthless — and unsafe —
anywhere else. Passing `--key` is also how you say "do not open a
browser" on a machine that has one. Create the token from
**Settings → API tokens**; token management deliberately requires a browser
session, so a token can never mint another token. For CI, prefer a token
limited to the one project (or organization) the job works on: it is refused
on every other project, and on account-level commands such as `stratum account`
([details](/reference/authentication/#project-and-organization-binding)).

> **Changed:** `stratum login --host <url>` *without* `--key` now opens a
> browser instead of prompting for a key. A script that piped a key into that
> prompt must pass `--key` or use the environment variables.

Two things to know either way:

- **Credentials land in `~/.stratum/config.json`.** The file is `0600` in a
  `0700` directory — including on installs upgraded from a release that left it
  world-readable — and is written atomically, so an interrupted write cannot
  destroy a session. It is still plaintext: treat it like the token itself. In
  CI, skip the file entirely and use the environment variables.
- **`login --key` verifies the key exists, not what it can do.** It calls the
  host's `/health` endpoint with your key, and an invalid or mistyped key
  fails there with `HTTP 401` before anything is saved. What it does *not*
  check is **scope**: a `read`-scoped token logs in fine and only fails on
  the first write. The browser flow has no such gap — you choose the scope at
  login and `--read-only` is the only way to end up with less than you need.

`stratum status` confirms which account you are:

```bash
stratum status
# Authenticated as you@example.com (usr_...)
```

### Signing up from an agent

An agent working for someone who has no Stratum account yet can request one,
using [agent-initiated signup](/reference/authentication/#agent-initiated-signup):

```bash
stratum signup --email you@example.com --username you --invite BETA-CODE --agent-name "Claude Code"
```

The command prints a short code and waits:

```text
  Type this code on the approval page:  WXYZ-4KHT

Check you@example.com for an email from Stratum and follow the approval link.
Waiting for approval (the request expires at 2026-11-02T12:15:00.000Z)...
```

The human opens the email, follows the link, and types the code. That creates
the account and signs them in. The command polls at the interval the server
suggests, then stores the new **agent token** in `~/.stratum/config.json`, the
same way `login --key` stores a token. It finishes by printing the agent it is
signed in as and the account that owns it:

```text
Signed up on https://app.usestratum.dev
Authenticated as agent Claude Code (agt_...)
  owned by you (usr_...)
```

| Option | |
|--------|-|
| `--email <address>` | Required. The human's address. The approval link goes there. |
| `--username <name>` | Required. The new account's username. |
| `--invite <code>` | The invite code, when the instance is in closed beta. |
| `--agent-name <name>` | The name the agent gets, shown in the approval email. Defaults to `Stratum CLI`. |
| `--model <model>` | The model the agent runs on, recorded on the agent. |
| `--host <url>` | The instance. Defaults to `https://app.usestratum.dev`. Must be `https://` (plain `http://` works for loopback only). |

The command exits non-zero, and nothing is saved, when:

- **The address already has an account** (`EMAIL_EXISTS`). Use `stratum login`
  instead. Agent signup never attaches an agent to an existing account.
- **The username is taken** (`USERNAME_TAKEN`). Choose another `--username`.
- **The invite code is missing or invalid** (`INVITE_REQUIRED`, `INVALID_INVITE`).
- **The request expires before approval** (`EXPIRED`), or someone types the wrong
  code too many times (`LOCKED`). Run `stratum signup` again.

A dropped connection or a server error while waiting is retried until the
request expires. The token is an agent token, so it cannot approve reviews.
Approvals stay with the human.

### Sessions renew themselves

An OAuth access token is good for an hour and the CLI refreshes it silently
when it expires, rotating the stored refresh token each time. You stay signed
in for up to 30 days of inactivity, and 180 days in total, after which
`stratum login` asks for approval again. An API token, by contrast, lives
until it expires or is revoked.

Rotation is coordinated across processes with a lock file
(`~/.stratum/config.lock`), so running several `stratum` commands at once is
safe. It has to be: presenting a refresh token that has already been rotated is
indistinguishable from a stolen one, and the server responds by revoking the
whole grant.

A read-only session — `--read-only`, or a `read`-scoped API token — is refused
on every request that is not a `GET` or a `HEAD`, with
`403 TOKEN_SCOPE_INSUFFICIENT`. Beyond `logout`, the CLI has no commands for
creating or revoking API tokens: that surface is deliberately
[session-only](/reference/authentication/#managing-tokens-requires-a-session), so
it lives in the settings UI.

## Projects

```bash
stratum init billing                 # create a project in your namespace
stratum init billing --org acme      # ...or under an organization
stratum init billing --public       # public instead of the default private
stratum projects                     # list your projects
stratum activity acme/billing        # recent events (changes, merges, evals)
```

`init` prints the project's git remote when one is provisioned.

Deleting a project is for its owner (or, for an organization's project, the
organization's owner and admins), irreversible, and asks you to repeat the
project reference as a confirmation token:

```bash
stratum project delete acme/billing --confirm acme/billing
```

Deletion is enqueued (the command prints the job id) and removes the project
and everything attached to it — see the
[projects API](/reference/endpoints/) for what the cascade covers.

## Workspaces and commits

A workspace is your isolated fork of the project; changes are proposed from it.

```bash
stratum workspace create acme/billing --name fix-retries
stratum workspace list acme/billing
stratum workspace delete acme/billing fix-retries
```

`stratum workspace delete` is refused while a change from the workspace is
still open (anything but merged, rejected or reverted), and each delete is
recorded in the audit log. A workspace that is more than 30 days old is cleaned up overnight, along with
its git remote, once no change from it is still in progress: every change from
it must be merged, rejected or reverted. A workspace with an open, evaluating,
accepted or promoted change is kept however old it is.

Sooner than that, a workspace is deleted overnight a week after its change
merged, as long as no other change from it is open and nothing was pushed to it
after the change's last evaluated commit. A project admin can turn this off
under **Workspaces** on the project's settings page (or with
`POST /api/projects/{namespace}/{slug}/workspace-cleanup` and
`{ "enabled": false }`); the 30-day rule still applies. A rejected change's
workspace waits for the 30 days.

`stratum commit` bridges a **local git checkout** to a workspace: it reads the
changes currently *staged* in your local repository (the index version, not the
working tree) and commits them to the workspace in one commit. Added and
modified files are sent with their full contents; staged deletions and renames
go through too:

```bash
git add src/retry.ts
git rm src/old-retry.ts
git mv src/backoff.ts src/retry/backoff.ts
stratum commit --project acme/billing --workspace fix-retries -m "Honour Retry-After"
```

A rename whose contents are unchanged moves the file as is, keeping its exact
bytes and mode. A rename you also edited (git shows it as `R` with a similarity
under 100%) is sent as a deletion of the old path and the new path's full
contents. A file with an unresolved merge conflict stops the command.

Staged modes go through as well: a new executable script, a `chmod +x` (or
`chmod -x`) on its own, and a rename or edit staged together with one all land
with the mode you staged.

The server answers with what the commit actually holds, and the command checks
it path by path against what you staged: each file's blob id, and that each
deletion and rename source is gone. When they match, the output ends with
`verified`. When they do not, for example a binary file that did not survive
being sent as text, the command stops and lists the paths that differ. The
commit has been made at that point, so fix it with a follow-up commit or a push.

Limits worth knowing: at most **2,000 paths** per commit, counting writes,
deletions and renames together, and **25 MB** of content. Written files are sent
as text, so for binary files or real commit history, push to the workspace's git
remote instead; the same change gate applies either way. Against a server that
predates deletions and renames, or file modes, the command stops with an error
rather than report a commit that left them out.

### Pushing to a workspace's git remote

A workspace is an ordinary smart-HTTP git remote at
`https://<host>/<namespace>/<slug>/workspaces/<workspace>.git`. git authenticates
to it with HTTP Basic, and takes a Stratum credential as the password (the
username is ignored). Fetching from it needs write access to the project, as
pushing does: a workspace is work in progress, not part of the published
project, so it is not readable by everyone even on a public project.

Your own `read_write` API token works, but it can do everything you can. For an
agent, or anything else you would rather not hand a full token, mint a
**short-lived credential for that one workspace** instead. The MCP tool
`stratum_workspace_remote` does this (see
[Pushing from a local checkout](/guides/mcp/#pushing-from-a-local-checkout)), as does
the API it calls:

```bash
curl -s -X POST "https://stratum.example.com/api/workspaces/@acme/billing/workspaces/fix-retries/remote-credential" \
  -H "Authorization: Bearer $STRATUM_TOKEN"
# → {"remote":"https://stratum.example.com/@acme/billing/workspaces/fix-retries.git",
#    "username":"stratum","token":"stratum_git_…","expiresAt":"…", …}
```

The credential works for `git fetch` and `git push` on that workspace and
nothing else, lasts an hour at most, and stops working as soon as the token that
minted it is revoked. A browser session cannot mint one; use a token.

Give it to git through a credential helper, which keeps it out of
`.git/config`:

```bash
export STRATUM_GIT_TOKEN='stratum_git_…'
git remote add stratum https://stratum.example.com/@acme/billing/workspaces/fix-retries.git
git config credential.https://stratum.example.com.helper \
  '!f() { echo username=stratum; echo "password=$STRATUM_GIT_TOKEN"; }; f'
git push stratum HEAD:main
```

Prefer the helper. Putting the credential in the URL for a one-off also works,
but it passes the secret in git's command-line arguments, where other local
processes and git's own diagnostics can read it until it expires:

```bash
git push "https://stratum:${STRATUM_GIT_TOKEN}@stratum.example.com/@acme/billing/workspaces/fix-retries.git" HEAD:main
```

If the workspace's change is already promoted, the push says so in its output,
for example `remote: Change chg_… is already promoted to pull request #742 by
@alice at 2026-12-13 01:02 UTC.` A push updates the workspace only: to update
the pull request, evaluate the change again and promote it again.

A workspace push may update the project's default branch name or the workspace
branch, plus tags. It lands on the workspace; open a change from it with
`stratum change create` as usual.

## Changes

```bash
stratum change create --project acme/billing --workspace fix-retries
# Created change chg_abc123 (evaluating)
# Evaluation queued — check it with `stratum change show chg_abc123`, or pass --wait

# Say what the change is: the title heads its page and names the pull request
stratum change create --project acme/billing --workspace fix-retries \
  --title "Retry on 5xx only" --description "A 4xx is the caller's mistake."

stratum change create --project acme/billing --workspace fix-retries --wait
# Created change chg_abc123 (evaluating)
# Evaluation: score 0.92, passed (accepted) — All evaluators passed.
```

On an instance with an evaluation queue (the hosted one has one), the gates run
**after** the change is created, so `change create` returns straight away with
the change `evaluating`. `--wait` polls until the verdict lands (up to ten
minutes) and prints it; a change still evaluating at that point is reported as
such, never as a failure. On an instance without the queue the verdict is
printed immediately, as before. Then:

```bash
stratum change list acme/billing --status open
stratum change show chg_abc123        # per-evaluator evidence + metered costs
stratum change review chg_abc123 --verdict request_changes --comment "Needs a test"
stratum change merge chg_abc123       # runs the full merge gate
stratum change merge chg_abc123 --squash
stratum change merge chg_abc123 --force   # denied unless policy allows force
stratum change reject chg_abc123
```

`review` sends `request_changes` (the comment-only verdict from the
[code review guide](/guides/code-review/) is not exposed here). **Approvals are made
in the browser**: the CLI authenticates with an OAuth grant or an API token,
and an `approve` verdict from either is refused, so `--verdict approve` prints
the change's URL to open instead. The change author's own approval never
counts toward required approvals. A refused merge
prints the blocking reasons — the codes are in the
[error reference](/reference/errors/).

## Policy

```bash
stratum policy check acme/billing                       # reads .stratum/policy.yaml
stratum policy check acme/billing path/to/policy.yaml
```

Checks a policy file with the same rules the merge gate uses, before you commit
it. A file that doesn't parse, or names an evaluator Stratum can't build, blocks
every merge until it is fixed. Each problem prints as `file:line:column message`
and the command exits `1`; a clean file prints the evaluators it would run and
exits `0`. The file is sent to the project you name, which needs read access,
and nothing is stored. Files over 64 KB are refused. A read-only API token
can't run it, because the check is a `POST`.

## Issues

```bash
stratum issue create acme/billing --title "Retry storms on 429" --body "..."
stratum issue create acme/billing --title "Retry storms" --change chg_abc123
stratum issue list acme/billing --status closed    # default is open
stratum issue close acme/billing 42
```

An issue created with `--change` auto-closes when that change merges — see
[Issues](/guides/issues/).

## Account

```bash
stratum account delete --confirm your-username
```

Irreversible, GDPR-grade erasure of your account and owned projects, confirmed
by repeating your username. Your credentials stop working the moment the
command returns; the deletion itself runs as a background job.

The CLI's token needs permission to delete the account: create it in the
browser, on the settings page, with "Can delete your account" ticked. With any
other token the command changes nothing and prints a link to the settings
page, where you can confirm the deletion in the browser instead.

## Errors and scripting

Every failure exits non-zero, so the CLI composes with `&&` and `set -e`. API
failures print an `Error: ...` line to stderr carrying the server's message —
plus the server's `reasons` as indented bullet lines when there are several,
as on a `PROTECTION_BLOCKED` merge. (Bad arguments are reported by the option
parser in its own `error: ...` format before any request is made.) The
machine-readable codes behind API errors are catalogued in the
[error reference](/reference/errors/).

## Reference

- [`cli/README.md`](https://github.com/stratum-eng/stratum/blob/main/cli/README.md) — the package's own quick reference
- [Getting started §6](/guides/getting-started/#6-connect-your-tools) — where the CLI
  fits in the end-to-end flow
- [OpenAPI specification](/reference/openapi/) — the API each command wraps

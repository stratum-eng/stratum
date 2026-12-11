# Workspaces API

## List Workspaces
`GET /api/workspaces/{namespace}/{slug}/workspaces`

## Create Workspace
`POST /api/workspaces/{namespace}/{slug}/workspaces`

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
  mode for a path that is neither written nor in the workspace.
- **Limits:** 2,000 paths per commit, all five kinds counted together; 25 MiB
  in all; 10 MiB per file or patch, and per patched result.
- **Who may commit:** project write access and workspace write access (its
  creator or a project admin). Every other refusal is a `404`.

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
  disabled; for an agent token, the agent is revoked).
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

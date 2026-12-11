# Issues API

Issues are numbered per project and addressed by that number. See the
[Issues user guide](../../user-guide/issues.md) for the concepts, and the
[OpenAPI specification](../openapi.yml) for exact schemas.

## Open an Issue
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

## List Issues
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

## Get an Issue
`GET /api/projects/{namespace}/{slug}/issues/{number}`

## Update an Issue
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

## Close an Issue
`POST /api/projects/{namespace}/{slug}/issues/{number}/close`

Requires **write** access and a user identity. No body. Despite the name it is
a **toggle**: it flips an open issue closed and a closed issue back open, and
answers with a `302` redirect (it backs the UI button). For an idempotent close
from a script, use `PATCH {"status": "closed"}` instead.

Issues linked to a change also close **automatically** when that change merges,
attributed to `system`.

## Add a Comment
`POST /api/projects/{namespace}/{slug}/issues/{number}/comments`

Read access is enough. `body` max 20,000 chars.

## List Comments
`GET /api/projects/{namespace}/{slug}/issues/{number}/comments`

Paginated with `limit` (default 100, max 500) and `offset`.

## Import Issues from GitHub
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
[user guide](../../user-guide/issues.md#importing-issues-from-github).

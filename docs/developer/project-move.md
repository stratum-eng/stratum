# Moving a project into an organization

How `POST /api/projects/{namespace}/{slug}/move` works, and why it is built this way. Added for SI-254 (move a personal project into an org), which shipped in PRs #852 to #856.

User-facing steps are in [Importing](../user-guide/importing.md). The API is in [Projects endpoints](../api/endpoints/projects.md).

## The ask

A lead imported `@ada/api` before creating the team's org. They need it to become `@acme/api` and keep its changes, issues, settings, workspaces and GitHub link, with old URLs and git remotes still working.

## What a project's identity is

- **The record is in KV only,** at `project:<namespace>:<slug>` (`src/storage/state.ts`). There is no D1 projects table. Its `id` (a UUID) never changes, and `ownerType`/`ownerId` decide who may read and write it (`src/utils/authz.ts`).
- **Most data is keyed by project id,** so a move doesn't touch it: workspaces, policy cache, backups, secrets, checks, agent reviews, GitHub issue maps, external pull requests, API token bindings, and `project_id` on changes, issues, events, webhooks, provenance and cost records.
- **The Artifacts repo was named from the namespace** (`ada__api`), and Artifacts can't rename a repo.
- **A few places copy the namespace string:** `github_repo_links`, `push_mirrors`, `namespace_claims`, the display name in `changes.project` and `issues.project`, and the KV keys `sync-status:` and `repo_snapshot:`.

## Decision 1: keep the repo; `project.remote` names it

The moved project keeps its Artifacts repo `ada__api`. Nothing copies git data, so every branch, tag, workspace fork and open change stays as it is, and the move takes milliseconds.

The cost is that a repo name no longer always matches the project's path:

- Callers read the repo name from `project.remote`, not from namespace and slug.
- `projectForRepo` reads a KV index `artifacts-repo:<repoName>` → project id first (`src/storage/project-repo.ts`), falling back to parsing the name, so existing projects need no backfill.
- A project created later at the old path would compute `ada__api` again. `repoNameForNewProject` checks for that and adds a short id suffix on a clash.

## Decision 2: aliases in KV, no migration

- `project-alias:<namespace>:<slug>` → `{ projectId, movedAt }` (`src/storage/project-alias.ts`). A new project created at that path takes it over, and the alias is deleted.
- The old path is handled by `src/middleware/moved-project.ts`, which runs after rate limiting. It acts only on a 404, so a request that found its project costs nothing extra. It then redirects only callers who may read the project now; anyone else keeps the 404, so a private project's new home stays hidden.
- **302 for GET and HEAD, 307 for anything else,** so an API write or a git push is sent again, body and all. Temporary codes on purpose: browsers keep a permanent redirect, and a project created at the old path later must not stay hidden behind it. Git follows redirects on `info/refs` by default, so old clone URLs and workspace remotes keep working.
- No D1 table is needed, so there is no migration.

## Decision 3: look up by project id, not by name

- `projectForChange` (`src/storage/project-for-change.ts`) uses `getProjectById` when a change has `project_id`, else the name lookup.
- `getProjectById` reads a KV index `project-id:<id>` → `{ namespace, slug }`, written by `setProject`. A miss falls back to the scan and writes the index.
- Prod had no `changes` rows with `project_id IS NULL` when this shipped (0 of 368), so the fallback matters only for speed.

## The move (`src/services/project-move.ts`)

**Refused when:**

| Code | Why |
|------|-----|
| `NOT_FOUND` | The caller isn't the project's direct owner (same answer as a project they can't see). |
| `ALREADY_IN_ORG` | The project already belongs to an org. |
| `ORG_NOT_FOUND` | No such org. |
| `NOT_ORG_ADMIN` | The caller isn't an admin of the target org. `effectiveOrgAccessLevel` applies the org's second-factor and IP rules. |
| `TOKEN_CANNOT_MOVE` | The API token is bound to one project or org. |
| `TARGET_TAKEN` | The new path holds a project or an alias. |
| `TARGET_DELETING` | The project is being deleted. |
| `CHANGE_EVALUATING` | A change is being evaluated. |
| `IMPORT_RUNNING` | An import or sync is running. |
| `GITHUB_NOT_LINKED` | A linked GitHub account's App installation isn't linked to the org, so webhooks and pushes would stop. |
| `PRIVATE_LIMIT` | The org is at its private-project limit. |
| `MOVE_IN_PROGRESS` (409) | Another move of this project, to a different org, holds its claim (SI-260). |
| `MOVE_UNAVAILABLE` (503) | The project's Durable Object couldn't be reached to take the claim. |

**One move at a time (SI-260):** after the checks above pass, the move claims the project in its `RepoDO` (keyed by project id, `src/storage/move-claim.ts`). The claim names the target org, and each move holding it has its own hold that lapses after two minutes, so a move that crashed frees it. A Durable Object handles one call at a time, so the claim's read and write can't interleave with another move's. A live claim for a different org refuses the second move with `MOVE_IN_PROGRESS`; a claim for the same org doesn't, since both write the same record and a move that stopped partway must be able to finish. Under the claim the project is read again at its personal path: if it is gone or no longer the caller's, the move is refused with `ALREADY_IN_ORG`, so a stale copy can't put it at a second path. Each move releases only its own hold when it returns, whatever the outcome, so a move into the same org that finishes first can't free the claim while another is still writing. With no `REPO_DO` binding (tests) the move runs without a claim. No migration is involved.

**Writes, in this order:**

1. The new record: same `id`, the org's namespace, `ownerType: "org"`, `ownerId` the org, `remote` unchanged.
2. The alias, the `artifacts-repo:` index and the `project-id:` index.
3. One D1 batch: `github_repo_links` and `push_mirrors` get the new path, `namespace_claims` loses the old one, and `changes.project` and `issues.project` get the new display name.
4. KV side keys: `sync-status:` is re-keyed, `repo_snapshot:` is deleted and rebuilds.
5. The old record is deleted (retried once), and an audit entry `project.moved` records from, to, actor and org. The audit write is best effort: if it fails, the move still stands without an entry.

KV writes aren't transactional, so recovery is best effort:

- **A failure before the D1 batch** is rolled back: the new path and alias are removed and the original record and its id index restored. If a rollback write fails too, it is logged (`Could not roll back a failed project move`) and the record at the new path can remain. Check both paths after a failed move.
- **A failure after the batch** leaves a working project at the new path. If the old record's delete failed both times, the old record also remains, so the former owner can still reach the project at the old path. Calling the move again, while the actor still passes the checks, sees the same project id at the target, removes the old record and finishes, without charging the private-project limit twice.

## Security

- Access changes on purpose (org members and org tokens gain the project), so the move needs both direct ownership and org admin. The settings page asks for the project's path typed in.
- An alias resolves only to a project id that still exists, and a newer project at the same path always wins.
- No secret moves; project secrets are keyed by id.
- The settings form's body is read under a byte cap (`readFormWithLimit` in `src/utils/request-body.ts`).

## Known limits

- The move claim lasts two minutes. A move that takes longer (it normally takes seconds) can be overlapped by a second move to another org once the claim lapses.
- A project can't be moved back out of an org from here.

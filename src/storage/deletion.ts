import { deletePostHogPerson } from "../analytics/posthog-person";
import { usageMeterName } from "../queue/usage-meter";
import { legacyChangeNotificationPrefsKey } from "../services/change-notifications";
import { forgetConnection } from "../services/github-pr-author";
import type { Env, ProjectEntry, WorkspaceEntry } from "../types";
import { durableObjectNamespace } from "../utils/durable-objects";
import { type AppError, toAppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";
import { tagDetailCachePrefix, treeListingCachePrefix } from "./artifacts-reads";
import { recordAudit } from "./audit";
import { tipDateStoreKey } from "./branch-recency";
import { changeDiffCachePrefixes } from "./change-diff-cache";
import { findActiveJobForTarget } from "./deletion-jobs";
import { eraseCommitAuthorEmail } from "./external-pull-requests";
import { deleteGaugeCharges } from "./gauge-index";
import { artifactsRepoNameFromRemote, deleteStagedTrees } from "./git-ops";
import { deleteIdentitiesForUser } from "./identities";
import { deleteOAuthDataForUser } from "./oauth";
import { deleteOrgCredentialRefusals, orgCredentialRefusalPrefix } from "./org-credential-refusals";
import { deleteOrgDefaultPolicy, orgDefaultPolicyKey } from "./org-default-policy";
import { withdrawInvitesSentBy } from "./org-invites";
import { deleteOrgTokenLifetime, orgTokenLifetimeKey } from "./org-token-lifetime";
import { repoViewCachePrefixes } from "./repo-view-cache";
import { deleteAllUserSessions } from "./sessions";
import { reenableUsersForConnectionRemoval } from "./sso";
import { listProjects } from "./state";
import { deleteSecondFactorDataForUser } from "./webauthn";

/**
 * Shared tombstone for anonymized cross-project contributions. A single
 * sentinel (vs a per-deletion opaque id) keeps erasure GDPR-clean and simple:
 * the identity is gone, the contribution stays. See PRD Open Question #3.
 */
export const DELETED_USER_SENTINEL = "deleted-user";

/**
 * Durable inventory of everything a project deletion must touch, captured
 * BEFORE any destruction so a re-drive after a partial cascade still knows
 * about FK children whose parents are already gone.
 */
export interface DeletionTarget {
  projectId: string;
  namespace: string;
  slug: string;
  name: string;
  workspaceNames: string[];
  forkRepoNames: string[];
  projectRepoName: string | null;
  changeIds: string[];
  webhookIds: string[];
  /**
   * Issue ids, captured so `issue_comments`, `issue_labels` and
   * `github_issue_comment_map` can be deleted by id-set. Those tables key on
   * `issue_id` alone, so they are unreachable from a project-scoped DELETE, and
   * neither migration 036 nor 071 declares foreign keys — nothing removes them
   * when their issue goes.
   */
  issueIds: string[];
  /**
   * True when any OTHER project shares this project's name or slug. Historical
   * D1 rows may carry a NULL project_id and only a bare `project` name — under
   * a collision, deleting those by name would destroy another tenant's rows,
   * so the cascade must skip them (and report them as residuals) instead.
   */
  nameCollision: boolean;
}

/**
 * Tables that gained a `project_id` column in migration 025 but whose
 * historical rows may still only be identifiable by the bare `project` name.
 * Order matters for the cascade: `changes`/`webhooks` are FK parents and must
 * come after their children (deleted separately by captured id-sets).
 */
const PROJECT_SCOPED_TABLES = [
  "changes",
  "webhooks",
  "provenance",
  "events",
  "cost_records",
  "commit_metrics",
  "issues",
  "deployments",
] as const;

/**
 * Project-scoped tables that postdate migration 025 and therefore have NO bare
 * `project` name column — they were never written by the pre-025 code paths, so
 * `project_id` is the only identifier a row can carry. They need their own list
 * because the name-form fallback above would be a `no such column: project`
 * error here, which the cascade would report as a failed deletion.
 *
 * `project_secrets` holds encrypted production credentials. Omitting it would
 * leave a deleted project's provider tokens in D1 permanently, reachable by no
 * UI and cleaned up by nothing.
 *
 * `github_repo_links` (migration 060) names the project as a repo's canonical
 * target; left behind, it would keep the repo from being claimed by anyone.
 */
const PROJECT_ID_ONLY_TABLES = [
  "project_secrets",
  "github_repo_links",
  // GitHub issue import (migration 071): the run log and the number map.
  "github_issue_imports",
  "github_issue_map",
  // Push mirror (migration 075): left behind, the row would keep its target
  // repository reserved (one mirror per repo) and keep the sweep nudging a
  // project that no longer exists.
  "push_mirrors",
  // Pull requests from the mirror (migration 080). Left behind, a project
  // created later under the same id could never bring the same pull request
  // numbers in, and the closure pass would keep reading rows for nothing.
  "external_pull_requests",
  // The files each change's evaluated diff touches (migration 097, SI-59).
  "change_paths",
  // A merge freeze (migration 114, SI-293). Left behind, it would freeze a
  // project created later under the same id.
  "project_merge_freezes",
  // GitHub checks branches (migration 115, SI-301). Left behind, the sweep
  // would keep trying to close pull requests for a project that is gone.
  "github_check_branches",
] as const;

/** Tables keyed by the globally-unique (namespace, slug) tuple. */
const NS_SLUG_TABLES = [
  "sync_history",
  "import_jobs",
  "import_metrics",
  "failed_imports",
  // A project's sync claim (migration 120, SI-377). Left behind, a project made
  // later at the same path would wait for it to lapse before it could sync.
  "sync_claims",
] as const;

/** D1 caps bound parameters per statement; 50 keeps IN-lists comfortably under it. */
const IN_LIST_CHUNK_SIZE = 50;

const ARTIFACTS_DELETE_MAX_ATTEMPTS = 3;

const PROJECT_PREFIX = "project:";
const WORKSPACE_PREFIX = "workspace:";

function workspacePrefix(projectId: string): string {
  return `${WORKSPACE_PREFIX}${projectId}:`;
}

function snapshotKey(namespace: string, slug: string): string {
  // Mirrors src/storage/repo-snapshot.ts, which URI-encodes both segments.
  return `repo_snapshot:${encodeURIComponent(namespace)}:${encodeURIComponent(slug)}`;
}

function syncStatusKey(namespace: string, slug: string): string {
  return `sync-status:${namespace}:${slug}`;
}

function policyKey(projectId: string): string {
  return `policy:${projectId}`;
}

/** state.ts's `project-id:` index (SI-254); the project's id points at its record. */
function projectIdIndexKey(projectId: string): string {
  return `project-id:${projectId}`;
}

function projectKey(namespace: string, slug: string): string {
  return `${PROJECT_PREFIX}${namespace}:${slug}`;
}

function legacyProjectKey(name: string): string {
  return `${PROJECT_PREFIX}${name}`;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/** KV `list` returns at most one page per call; loop the cursor to exhaustion. */
async function listKeysPaginated(kv: KVNamespace, prefix: string): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  while (true) {
    const page = await kv.list(cursor ? { prefix, cursor } : { prefix });
    for (const key of page.keys) names.push(key.name);
    if (page.list_complete) break;
    cursor = page.cursor;
    // Defensive: a stub or degenerate response without a cursor must not spin.
    if (!cursor) break;
  }
  return names;
}

/**
 * Captures identifiers for records associated with a project.
 *
 * When the project name collides with another project, only records linked by
 * `project_id` are included; otherwise, legacy records with a matching project
 * name are included as well.
 *
 * @param table - The dependent table from which to capture identifiers
 * @param name - The project name used to match legacy records
 * @param nameCollision - Whether another project shares the project name or slug
 * @returns The captured record identifiers
 */
async function selectIds(
  db: D1Database,
  table: "changes" | "webhooks" | "issues",
  projectId: string,
  name: string,
  nameCollision: boolean,
): Promise<string[]> {
  // Under a name collision the bare-name form would also match another tenant's
  // NULL-project_id rows, so their FK children would be scooped into our id-set
  // and deleted (cross-tenant loss). When colliding, capture by project_id only;
  // NULL-id children are left behind (surfaced as residuals by the cascade).
  const stmt = nameCollision
    ? db.prepare(`SELECT id FROM ${table} WHERE project_id = ?`).bind(projectId)
    : db
        .prepare(
          `SELECT id FROM ${table} WHERE project_id = ? OR (project_id IS NULL AND project = ?)`,
        )
        .bind(projectId, name);
  const result = await stmt.all<{ id: string }>();
  return result.results.map((row) => row.id);
}

/** Whether any OTHER project shares this project's name or slug. */
async function detectNameCollision(
  env: Env,
  project: ProjectEntry,
  logger: Logger,
): Promise<boolean> {
  // Historical rows record whichever form the creating caller used (name or
  // slug), so any overlap in either identifier counts as a collision.
  const identifiers = new Set([project.name, project.slug]);
  const projectKeys = await listKeysPaginated(env.STATE, PROJECT_PREFIX);
  for (const key of projectKeys) {
    const raw = await env.STATE.get(key);
    if (!raw) continue;
    let other: ProjectEntry;
    try {
      other = JSON.parse(raw) as ProjectEntry;
    } catch (error) {
      logger.error(
        "Failed to parse project entry during collision scan",
        error instanceof Error ? error : undefined,
        { key },
      );
      continue;
    }
    if (!other || typeof other !== "object" || other.id === project.id) continue;
    if (identifiers.has(other.name) || identifiers.has(other.slug)) {
      logger.warn("Deletion target name collides with another project", {
        projectId: project.id,
        otherId: other.id,
        name: project.name,
      });
      return true;
    }
  }
  return false;
}

/**
 * Resolve and return the full deletion inventory for a project. Pure data
 * capture — nothing is deleted here. The result is persisted into the
 * deletion job so a crash mid-cascade never loses track of FK children.
 */
export async function captureDeletionTarget(
  env: Env,
  project: ProjectEntry,
  logger: Logger,
): Promise<Result<DeletionTarget, AppError>> {
  try {
    const workspaceKeys = await listKeysPaginated(env.STATE, workspacePrefix(project.id));
    const workspaceNames: string[] = [];
    const forkRepoNames = new Set<string>();
    for (const key of workspaceKeys) {
      workspaceNames.push(key.substring(workspacePrefix(project.id).length));
      const raw = await env.STATE.get(key);
      if (!raw) continue;
      try {
        const entry = JSON.parse(raw) as WorkspaceEntry;
        const repoName =
          typeof entry.remote === "string" ? artifactsRepoNameFromRemote(entry.remote) : null;
        if (repoName) forkRepoNames.add(repoName);
      } catch (error) {
        // A corrupt workspace entry still gets its KV key deleted (captured
        // above); we just can't resolve its Artifacts fork. Surface it loudly.
        logger.error(
          "Failed to parse workspace entry during deletion capture",
          error instanceof Error ? error : undefined,
          { key },
        );
      }
    }

    const projectRepoName = artifactsRepoNameFromRemote(project.remote);

    // Collision scan runs BEFORE the id capture so `selectIds` can apply the
    // guard — otherwise the name-form capture scoops another tenant's FK
    // children. Computed ONCE so the cascade and verifier apply the exact same
    // scoping decision on every re-drive.
    const nameCollision = await detectNameCollision(env, project, logger);

    const changeIds = await selectIds(env.DB, "changes", project.id, project.name, nameCollision);
    const webhookIds = await selectIds(env.DB, "webhooks", project.id, project.name, nameCollision);
    const issueIds = await selectIds(env.DB, "issues", project.id, project.name, nameCollision);

    return ok({
      projectId: project.id,
      namespace: project.namespace,
      slug: project.slug,
      name: project.name,
      workspaceNames,
      forkRepoNames: [...forkRepoNames],
      projectRepoName,
      changeIds,
      webhookIds,
      issueIds,
      nameCollision,
    });
  } catch (error) {
    const appError = toAppError(error);
    logger.error("Failed to capture deletion target", appError, { projectId: project.id });
    return err(appError);
  }
}

/**
 * Whether a project's owning user is soft-`deleting`. Queue consumers call this
 * as their first action so a merge/import/sync landing mid-delete can't
 * re-create rows for a project whose owner is being erased.
 *
 * Only user-owned projects are gated here: an org owner isn't a `users` row, and
 * the account cascade deletes org-owned projects through its own path (Task 5),
 * so a per-consumer org lookup would add cost without changing the outcome. Fails
 * OPEN on a DB error (returns false) — a transient lookup failure must not wedge
 * the merge hot path; the verifier still degrades a racing writer to `incomplete`.
 */
export async function isTargetDeleting(
  env: Env,
  project: ProjectEntry,
  logger: Logger,
): Promise<boolean> {
  // The project itself may be mid-deletion (a project-scoped cascade), regardless
  // of owner type. The owner-account check below only covers user-owned projects,
  // so a project-delete would otherwise let merges/imports/syncs keep running
  // against a repo being torn down. Check the active project job first.
  const activeProjectJob = await findActiveJobForTarget(env.DB, logger, "project", project.id);
  if (activeProjectJob.success && activeProjectJob.data) return true;

  if (project.ownerType !== "user") return false;
  try {
    const row = await env.DB.prepare("SELECT deleting_at FROM users WHERE id = ?")
      .bind(project.ownerId)
      .first<{ deleting_at: string | null }>();
    return row?.deleting_at != null;
  } catch (error) {
    logger.error(
      "Failed to check owner deleting status",
      error instanceof Error ? error : undefined,
      { projectId: project.id, ownerId: project.ownerId },
    );
    return false;
  }
}

async function deleteByIdChunks(
  db: D1Database,
  table: string,
  column: string,
  ids: readonly string[],
): Promise<void> {
  for (const batch of chunk(ids, IN_LIST_CHUNK_SIZE)) {
    const placeholders = batch.map(() => "?").join(", ");
    await db
      .prepare(`DELETE FROM ${table} WHERE ${column} IN (${placeholders})`)
      .bind(...batch)
      .run();
  }
}

/**
 * Delete a project-scoped table. Rows are matched by `project_id`; NULL-id
 * historical rows are additionally matched by name ONLY when no other project
 * shares the name — under a collision the name form could hit another
 * tenant's rows, so those rows are skipped and reported as residuals instead.
 */
async function deleteProjectScopedTable(
  db: D1Database,
  table: string,
  target: DeletionTarget,
  residuals: string[],
): Promise<void> {
  if (target.nameCollision) {
    const row = await db
      .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id IS NULL AND project = ?`)
      .bind(target.name)
      .first<{ n: number }>();
    if ((row?.n ?? 0) > 0) {
      residuals.push(`d1:${table}:null-id-rows-skipped(name-collision)`);
    }
    await db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).bind(target.projectId).run();
    return;
  }
  await db
    .prepare(`DELETE FROM ${table} WHERE project_id = ? OR (project_id IS NULL AND project = ?)`)
    .bind(target.projectId, target.name)
    .run();
}

/**
 * Delete one Artifacts repo with a bounded retry (no sleeps — callers run in
 * tests too). "Not found"-ish failures are success: the repo is already gone
 * and the cascade is idempotent. Returns false only on permanent failure.
 */
async function deleteArtifactsRepo(env: Env, name: string, logger: Logger): Promise<boolean> {
  for (let attempt = 1; attempt <= ARTIFACTS_DELETE_MAX_ATTEMPTS; attempt++) {
    try {
      await env.ARTIFACTS.delete(name);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/not[ _-]?found|404|does not exist|no such/i.test(message)) {
        logger.debug("Artifacts repo already absent", { name });
        return true;
      }
      logger.warn("Artifacts delete failed", {
        name,
        attempt,
        maxAttempts: ARTIFACTS_DELETE_MAX_ATTEMPTS,
        error: message,
      });
    }
  }
  return false;
}

/**
 * Purge a Durable Object's storage via its `purge()` RPC; false on failure.
 *
 * Generic over the namespace's class because the bindings differ: MERGE_QUEUE
 * and REPO_DO are untyped namespaces while USAGE_METER is parameterised by its
 * class (`src/types.ts`), and the two are not assignable to one another. The
 * `purge()` call is asserted below either way, since a typed stub is not enough
 * to prove the method exists on an untyped one.
 */
async function purgeDurableObject<T extends Rpc.DurableObjectBranded | undefined>(
  namespace: DurableObjectNamespace<T> | undefined,
  key: string,
  label: string,
  logger: Logger,
): Promise<boolean> {
  if (!namespace) {
    // Tests (and minimal deployments) run without the DO bindings; nothing to purge.
    logger.debug("DO binding absent; skipping purge", { label, key });
    return true;
  }
  try {
    const stub = namespace.get(namespace.idFromName(key)) as unknown as {
      purge(): Promise<void>;
    };
    await stub.purge();
    return true;
  } catch (error) {
    logger.error(
      "Failed to purge Durable Object storage",
      error instanceof Error ? error : undefined,
      { label, key },
    );
    return false;
  }
}

async function deleteKvKey(
  env: Env,
  key: string,
  residuals: string[],
  logger: Logger,
): Promise<void> {
  try {
    await env.STATE.delete(key);
  } catch (error) {
    logger.error("Failed to delete KV key", error instanceof Error ? error : undefined, { key });
    residuals.push(`kv:${key}`);
  }
}

/**
 * Delete the KV caches that hold a project's code or file names: change diffs,
 * repository views, tree listings, tag details and branch tip dates (all keyed
 * by project id) and merge conflict records (keyed by a random id, naming the
 * project in the value). The repository snapshot is keyed by namespace and slug
 * and goes later with the project entry. A failure is a residual, like any
 * other KV step, so a re-drive tries again.
 */
async function deleteProjectCaches(
  env: Env,
  target: { projectId: string; namespace: string; slug: string },
  residuals: string[],
  logger: Logger,
): Promise<void> {
  const prefixes = [
    ...changeDiffCachePrefixes(target.projectId),
    ...repoViewCachePrefixes(target.projectId),
    treeListingCachePrefix(target.projectId),
    tagDetailCachePrefix(target.projectId),
  ];
  for (const prefix of prefixes) {
    let keys: string[];
    try {
      keys = await listKeysPaginated(env.STATE, prefix);
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      logger.error("Failed to list cache keys during cascade", cause, { prefix });
      residuals.push(`kv:${prefix}list-failed`);
      continue;
    }
    for (const key of keys) await deleteKvKey(env, key, residuals, logger);
  }
  // One exact key, not a prefix: `branch_tip_dates:v1:proj_1` is a prefix of
  // `proj_10`'s key.
  await deleteKvKey(env, tipDateStoreKey(target.projectId), residuals, logger);
  let conflictKeys: string[];
  try {
    conflictKeys = await listKeysPaginated(env.STATE, CONFLICT_PREFIX);
  } catch (error) {
    logger.error(
      "Failed to list conflict records during cascade",
      error instanceof Error ? error : undefined,
    );
    residuals.push(`kv:${CONFLICT_PREFIX}list-failed`);
    return;
  }
  for (const key of conflictKeys) {
    let record: ConflictRecord | null = null;
    try {
      const raw = await env.STATE.get(key);
      record = raw === null ? null : (JSON.parse(raw) as ConflictRecord);
    } catch {
      // Unreadable: not provably this project's, so leave it to its TTL.
      continue;
    }
    if (record?.namespace === target.namespace && record?.slug === target.slug) {
      await deleteKvKey(env, key, residuals, logger);
    }
  }
}

/** Merge conflict records (`src/routes/changes.ts`), one per conflict. */
const CONFLICT_PREFIX = "conflict:";

/** The part of a conflict record that names its project. */
interface ConflictRecord {
  namespace?: unknown;
  slug?: unknown;
}

/**
 * Destroy every byte tied to a captured deletion target, children before
 * parents and KV last (the project entry is the tombstone-of-record: while it
 * exists a re-drive can always re-resolve the target). Every step is
 * idempotent; the function reports failures as residuals or a Result error and
 * never throws.
 *
 * @param target - Captured identifiers and names for the project and its related resources
 * @returns The residual cleanup identifiers, or an application error if the cascade cannot complete
 */
export async function deleteProjectCascade(
  env: Env,
  target: DeletionTarget,
  logger: Logger,
): Promise<Result<{ residuals: string[] }, AppError>> {
  const residuals: string[] = [];
  try {
    // 0) GitHub (SI-310): close the project's draft checks pull requests and
    // delete their branches while its entry still names its GitHub credential.
    // Step 1 removes their rows, after which nothing could find them again.
    // Loaded on demand: the GitHub checks module is large, and deletion is
    // imported by modules it depends on.
    const { closeGitHubCheckBranchesForDeletion } = await import("../github/actions-checks");
    const github = await closeGitHubCheckBranchesForDeletion(env, logger, target.projectId);
    residuals.push(...github.residuals);

    // 1) D1 — FK children first, keyed by the id-sets captured up front so
    // they stay deletable even after a crash removed their parents.
    await deleteByIdChunks(env.DB, "eval_runs", "change_id", target.changeIds);
    await deleteByIdChunks(env.DB, "checks", "change_id", target.changeIds);
    await deleteByIdChunks(env.DB, "reviewer_jobs", "change_id", target.changeIds);
    await deleteByIdChunks(env.DB, "agent_reviews", "change_id", target.changeIds);
    await deleteByIdChunks(env.DB, "change_comments", "change_id", target.changeIds);
    await deleteByIdChunks(env.DB, "change_reviews", "change_id", target.changeIds);
    await deleteByIdChunks(env.DB, "webhook_deliveries", "webhook_id", target.webhookIds);
    await deleteByIdChunks(env.DB, "issue_comments", "issue_id", target.issueIds);
    await deleteByIdChunks(env.DB, "issue_labels", "issue_id", target.issueIds);
    await deleteByIdChunks(env.DB, "github_issue_comment_map", "issue_id", target.issueIds);
    for (const table of PROJECT_SCOPED_TABLES) {
      await deleteProjectScopedTable(env.DB, table, target, residuals);
    }
    // Again now that the changes are gone: an agent review is recorded only
    // while its change exists (SI-135), so one a delivery recorded between the
    // first pass and the changes' delete is caught here, and none can follow.
    await deleteByIdChunks(env.DB, "agent_reviews", "change_id", target.changeIds);
    // Which change emails went out (SI-354), and their hourly limits (SI-362).
    // After the changes' delete: a claim or an hour is inserted only while its
    // change exists, so one that landed first is removed here, and none can
    // follow.
    await deleteByIdChunks(env.DB, "change_notification_sent", "change_id", target.changeIds);
    await deleteByIdChunks(env.DB, "change_notification_hourly", "change_id", target.changeIds);
    // Unaffected by nameCollision: with no `project` column there is no way for
    // a row of another tenant's to be selected by name in the first place.
    for (const table of PROJECT_ID_ONLY_TABLES) {
      await env.DB.prepare(`DELETE FROM ${table} WHERE project_id = ?`)
        .bind(target.projectId)
        .run();
    }

    // 2) Tables keyed by the globally-unique (namespace, slug) tuple.
    for (const table of NS_SLUG_TABLES) {
      await env.DB.prepare(`DELETE FROM ${table} WHERE namespace = ? AND slug = ?`)
        .bind(target.namespace, target.slug)
        .run();
    }

    // 3) Artifacts — forks first, then the project repo. Permanent failures
    // become residuals (never silently done); the job re-drives them later.
    const repoNames = [...target.forkRepoNames];
    if (target.projectRepoName) repoNames.push(target.projectRepoName);
    for (const name of repoNames) {
      const deleted = await deleteArtifactsRepo(env, name, logger);
      if (!deleted) residuals.push(`artifacts:${name}`);
    }

    // 3b) Staged trees in the REPO_OBJECTS bucket (SI-186), where one is bound.
    // They hold the project's files as of each staged commit.
    if (env.REPO_OBJECTS) {
      try {
        await deleteStagedTrees(env.REPO_OBJECTS, target.projectId);
      } catch (error) {
        logger.error(
          "Failed to delete staged trees during cascade",
          error instanceof Error ? error : undefined,
          { projectId: target.projectId },
        );
        residuals.push(`r2:staged-trees:${target.projectId}`);
      }
    }

    // 4) Durable Objects. RepoDO is keyed by project.id; MergeQueue is keyed
    // by change.project (see routes/changes.ts), which historically holds the
    // bare name OR the id depending on the creating path — purge every form.
    if (
      !(await purgeDurableObject(
        durableObjectNamespace(env, "REPO_DO"),
        target.projectId,
        "RepoDO",
        logger,
      ))
    ) {
      residuals.push(`do:RepoDO:${target.projectId}`);
    }
    // Under a name collision the name/slug-addressed MergeQueue DO is shared with
    // the other tenant, so purge only the project_id form; leave (and report) the
    // name/slug forms rather than wipe another tenant's merge-queue state.
    const mergeQueueKeys = new Set<string>([target.projectId]);
    if (!target.nameCollision) {
      mergeQueueKeys.add(target.name);
      mergeQueueKeys.add(target.slug);
    } else {
      residuals.push("do:MergeQueue:name-forms-skipped(name-collision)");
    }
    for (const key of mergeQueueKeys) {
      if (
        !(await purgeDurableObject(
          durableObjectNamespace(env, "MERGE_QUEUE"),
          key,
          "MergeQueue",
          logger,
        ))
      ) {
        residuals.push(`do:MergeQueue:${key}`);
      }
    }
    // USAGE_METER is deliberately absent from this cascade, and its absence is
    // the point of the aggregate it counts against: the meter is keyed on an
    // ENFORCEMENT subject (a user, or a paid org) and never on a project, so a
    // project deletion must not touch it. Purging it here would refund the
    // month by deleting a project — exactly what keeping `usage_periods` out of
    // PROJECT_SCOPED_TABLES prevents (migration 054). The ACCOUNT cascade
    // erases it, and nothing else does.

    // 5) KV last, project entry very last: as long as the entry exists, the
    // project is still resolvable and a re-drive can recapture everything.
    // First the caches that hold the project's code (SI-182): change diffs,
    // repository views, tree listings, tags and branch dates, keyed by project
    // id, and merge conflict records, which name the project inside the value. They expire
    // within days on their own, but a deleted project's code should not wait.
    await deleteProjectCaches(env, target, residuals, logger);
    let workspaceKeys: string[] = [];
    try {
      workspaceKeys = await listKeysPaginated(env.STATE, workspacePrefix(target.projectId));
    } catch (error) {
      // Fall back to the captured names; the verifier re-lists for stragglers.
      logger.error(
        "Failed to list workspace keys during cascade",
        error instanceof Error ? error : undefined,
        { projectId: target.projectId },
      );
      residuals.push(`kv:${workspacePrefix(target.projectId)}list-failed`);
    }
    const keySet = new Set(workspaceKeys);
    for (const name of target.workspaceNames) {
      keySet.add(`${workspacePrefix(target.projectId)}${name}`);
    }
    for (const key of keySet) {
      await deleteKvKey(env, key, residuals, logger);
    }
    await deleteKvKey(env, snapshotKey(target.namespace, target.slug), residuals, logger);
    await deleteKvKey(env, syncStatusKey(target.namespace, target.slug), residuals, logger);
    await deleteKvKey(env, policyKey(target.projectId), residuals, logger);
    await deleteKvKey(env, projectIdIndexKey(target.projectId), residuals, logger);
    await deleteKvKey(env, projectKey(target.namespace, target.slug), residuals, logger);
    await deleteKvKey(env, legacyProjectKey(target.name), residuals, logger);

    return ok({ residuals });
  } catch (error) {
    // Contract: this function never throws. A hard failure (e.g. D1 down)
    // surfaces as a Result error; the job stays re-driveable.
    const appError = toAppError(error);
    logger.error("Project deletion cascade failed", appError, { projectId: target.projectId });
    return err(appError);
  }
}

async function countRows(db: D1Database, sql: string, bindings: unknown[]): Promise<number> {
  const row = await db
    .prepare(sql)
    .bind(...bindings)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function countByIdChunks(
  db: D1Database,
  table: string,
  column: string,
  ids: readonly string[],
): Promise<number> {
  let total = 0;
  for (const batch of chunk(ids, IN_LIST_CHUNK_SIZE)) {
    const placeholders = batch.map(() => "?").join(", ");
    total += await countRows(
      db,
      `SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IN (${placeholders})`,
      [...batch],
    );
  }
  return total;
}

/**
 * Reconciliation pass: re-query every store for anything the cascade should
 * have removed. "No orphans" is a checked invariant, not an assertion — only
 * an empty residual set lets a job finish `completed`.
 *
 * Artifacts is intentionally NOT verified here: the binding offers no cheap
 * existence check (get() mints repo handles, list() is unbounded), so we trust
 * the cascade's step-3 residuals, which already report every repo that failed
 * to delete.
 *
 * @returns The remaining residual identifiers, or an error if verification fails
 */
export async function verifyProjectDeleted(
  env: Env,
  target: DeletionTarget,
  logger: Logger,
): Promise<Result<{ residuals: string[] }, AppError>> {
  const residuals: string[] = [];
  try {
    const childCounts: [string, string, readonly string[]][] = [
      ["eval_runs", "change_id", target.changeIds],
      ["checks", "change_id", target.changeIds],
      ["reviewer_jobs", "change_id", target.changeIds],
      ["agent_reviews", "change_id", target.changeIds],
      ["change_comments", "change_id", target.changeIds],
      ["change_reviews", "change_id", target.changeIds],
      ["change_notification_sent", "change_id", target.changeIds],
      ["change_notification_hourly", "change_id", target.changeIds],
      ["webhook_deliveries", "webhook_id", target.webhookIds],
      ["issue_comments", "issue_id", target.issueIds],
      ["issue_labels", "issue_id", target.issueIds],
      ["github_issue_comment_map", "issue_id", target.issueIds],
    ];
    for (const [table, column, ids] of childCounts) {
      const n = await countByIdChunks(env.DB, table, column, ids);
      if (n > 0) residuals.push(`d1:${table}:${n}-rows`);
    }

    for (const table of PROJECT_SCOPED_TABLES) {
      const n = target.nameCollision
        ? await countRows(env.DB, `SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`, [
            target.projectId,
          ])
        : await countRows(
            env.DB,
            `SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ? OR (project_id IS NULL AND project = ?)`,
            [target.projectId, target.name],
          );
      if (n > 0) residuals.push(`d1:${table}:${n}-rows`);
    }

    for (const table of PROJECT_ID_ONLY_TABLES) {
      const n = await countRows(env.DB, `SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`, [
        target.projectId,
      ]);
      if (n > 0) residuals.push(`d1:${table}:${n}-rows`);
    }

    for (const table of NS_SLUG_TABLES) {
      const n = await countRows(
        env.DB,
        `SELECT COUNT(*) AS n FROM ${table} WHERE namespace = ? AND slug = ?`,
        [target.namespace, target.slug],
      );
      if (n > 0) residuals.push(`d1:${table}:${n}-rows`);
    }

    const workspaceKeys = await listKeysPaginated(env.STATE, workspacePrefix(target.projectId));
    for (const key of workspaceKeys) residuals.push(`kv:${key}`);

    const singletonKeys = [
      snapshotKey(target.namespace, target.slug),
      syncStatusKey(target.namespace, target.slug),
      policyKey(target.projectId),
      projectKey(target.namespace, target.slug),
      legacyProjectKey(target.name),
      projectIdIndexKey(target.projectId),
    ];
    for (const key of singletonKeys) {
      const value = await env.STATE.get(key);
      if (value !== null) residuals.push(`kv:${key}`);
    }

    return ok({ residuals });
  } catch (error) {
    const appError = toAppError(error);
    logger.error("Project deletion verification failed", appError, {
      projectId: target.projectId,
    });
    return err(appError);
  }
}

/**
 * Every cross-project identity column that names a user. Anonymizing these to
 * the shared sentinel erases the person while preserving the contribution
 * (GDPR: right-to-erasure without destroying other tenants' history). Runs
 * AFTER the user's owned projects are deleted, so only cross-project rows
 * remain to rewrite.
 */
const IDENTITY_COLUMNS: readonly [table: string, column: string][] = [
  ["audit_log", "actor_id"],
  ["provenance", "agent_id"],
  ["issues", "author_id"],
  ["change_comments", "author_id"],
  ["change_reviews", "reviewer_id"],
  ["webhooks", "created_by"],
  ["changes", "agent_id"],
  // Deploy rows survive an erasure whenever the project is org-owned, so the
  // "who rotated this credential" and "who approved this production deploy"
  // trails would otherwise keep naming a deleted account indefinitely. The
  // secret VALUES are not touched here — those go with the project cascade,
  // which is the only thing that may destroy another tenant's deploy config.
  ["project_secrets", "created_by"],
  ["project_secrets", "updated_by"],
  // Only matches a user id; a deployment requested by an agent carries that
  // agent's id under requested_by_type = 'agent' and is left alone.
  ["deployments", "requested_by_id"],
  ["deployments", "approved_by"],
  // A run row outlives the member who started it whenever the project is
  // org-owned: project deletion removes the table, account erasure does not.
  ["github_issue_imports", "initiated_by"],
  // Pull requests from the mirror (migration 080): who imported one, and who
  // confirmed its contributor agreement. Org-owned projects outlive an erasure.
  ["external_pull_requests", "imported_by"],
  ["external_pull_requests", "agreement_confirmed_by"],
  // Who froze merges on a project (migration 114, SI-293). An org-owned
  // project's freeze outlives the erasure of the admin who set it.
  ["project_merge_freezes", "frozen_by"],
  // Cost rows outlive an erasure by two routes: the project is org-owned, or it
  // is agent-owned and so never cascaded at all (only `ownerType === "user"`
  // projects are). In the agent case the row was stamped with the *user* id by
  // `resolveBillingSubject`'s agent walk, and step 3 of the cascade then deletes
  // the agent — destroying the only link that could re-derive the attribution
  // and leaving a bare, unresolvable account id behind. `cost_records` has no
  // foreign key to `users`, so nothing else catches it. Only `owner_id` is
  // rewritten: `quantity` and `kind` are what the spend was, not who incurred
  // it, and the row must stay readable as spend that happened.
  ["cost_records", "owner_id"],
  // `usage_periods.owner_id` is deliberately NOT here, and its absence is a
  // decision rather than an oversight. Rewriting it to the shared sentinel
  // would collide two erased users' rows on PRIMARY KEY (owner_id, period,
  // meter) and throw mid-erasure; and there is nothing worth preserving. A cost
  // row is evidence that spend happened and reads perfectly well with the payer
  // anonymized, whereas an aggregate exists only to be compared against a limit
  // for a subject that no longer exists. `deleteAccountCascade` below deletes
  // those rows outright instead.
];

/**
 * Rewrite every identity column that names `userId` to the shared sentinel.
 * Idempotent: re-running matches nothing (the id is already gone). Never
 * deletes — the contribution stays, only the author is anonymized.
 */
export async function anonymizeUserContributions(
  db: D1Database,
  userId: string,
  logger: Logger,
): Promise<Result<void, AppError>> {
  try {
    for (const [table, column] of IDENTITY_COLUMNS) {
      await db
        .prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`)
        .bind(DELETED_USER_SENTINEL, userId)
        .run();
    }
    // A change waiting on this person to promote it (SI-54) outlives them when
    // the project is org-owned. Rewriting the recipient to the sentinel would
    // keep a record nobody can be told about, so the record goes: the change
    // stays, and the next refusal records whoever asks then.
    await db
      .prepare(
        `UPDATE changes SET promotion_waiting_since = NULL, promotion_waiting_reason = NULL,
           promotion_waiting_sha = NULL, promotion_waiting_user_id = NULL,
           promotion_waiting_url = NULL, promotion_notified_at = NULL,
           promotion_reminded_at = NULL, promotion_notice_attempted_at = NULL
         WHERE promotion_waiting_user_id = ?`,
      )
      .bind(userId)
      .run();
    logger.info("Anonymized user contributions", { userId });
    return ok(undefined);
  } catch (error) {
    const appError = toAppError(error);
    logger.error("Failed to anonymize user contributions", appError, { userId });
    return err(appError);
  }
}

/**
 * Remove the client IP and request path from the `org.ip_access_denied` audit
 * rows of an account being erased (SI-180): rows where the account itself was
 * refused, and rows for its agents. The org keeps the entry (who was refused,
 * when, the method), but not where the person was connecting from.
 *
 * Migration 109's rule D accepts exactly this edit (`json_remove` of `$.ip`
 * and `$.path`, nothing else) and only while the users row has `deleting_at`
 * set, so it is (re)asserted first. It has to run before
 * `anonymizeUserContributions` rewrites `actor_id` and before the cascade
 * deletes the agents, because after either the rows can no longer be tied to
 * this account. A row written after the account is marked (a request that
 * passed authentication just before) is stripped as it is inserted, by
 * migration 109's `audit_log_scrub_erased_ip` trigger. Idempotent: a re-run
 * finds no `ip` or `path` left.
 */
export async function scrubErasedUserIps(
  db: D1Database,
  userId: string,
  logger: Logger,
): Promise<Result<{ scrubbed: number }, AppError>> {
  try {
    await db
      .prepare("UPDATE users SET deleting_at = COALESCE(deleting_at, ?) WHERE id = ?")
      .bind(new Date().toISOString(), userId)
      .run();
    const result = await db
      .prepare(
        `UPDATE audit_log SET detail = json_remove(detail, '$.ip', '$.path')
         WHERE action = 'org.ip_access_denied'
           AND json_valid(detail)
           AND (json_type(detail, '$.ip') IS NOT NULL OR json_type(detail, '$.path') IS NOT NULL)
           AND (actor_id = ? OR actor_id IN (SELECT id FROM agents WHERE owner_id = ?))`,
      )
      .bind(userId, userId)
      .run();
    const scrubbed = result.meta?.changes ?? 0;
    if (scrubbed > 0)
      logger.info("Removed IPs from refused-address audit rows", { userId, scrubbed });
    return ok({ scrubbed });
  } catch (error) {
    const appError = toAppError(error);
    logger.error("Failed to remove IPs from refused-address audit rows", appError, { userId });
    return err(appError);
  }
}

/**
 * Erase `userId` — and the account's email — from audit_log `subject` and
 * `detail` (#425). `actor_id` is handled with the other identity columns by
 * `anonymizeUserContributions`; this covers the rest of the row, where a
 * person can be named as the thing acted on (`subject`) or inside the detail
 * JSON under any key or in any array (`userId`, `ownerId`, `reenabledUserIds`).
 *
 * This is one of the very few writes the append-only trigger accepts
 * (migration 069), and it accepts it only while the users row exists with
 * `deleting_at` set — so this must run BEFORE the cascade deletes that row.
 * `deleting_at` is (re)asserted here because the trigger depends on it, rather
 * than trusting every caller to have marked the account first.
 *
 * The detail rewrite replaces whole JSON string tokens (`"<value>"`), never a
 * fragment of a longer string, and the trigger re-derives exactly that edit.
 * Idempotent: a re-run finds no remaining token and updates nothing.
 */
export async function eraseUserFromAuditLog(
  db: D1Database,
  userId: string,
  logger: Logger,
): Promise<Result<void, AppError>> {
  try {
    await db
      .prepare("UPDATE users SET deleting_at = COALESCE(deleting_at, ?) WHERE id = ?")
      .bind(new Date().toISOString(), userId)
      .run();
    const user = await db
      .prepare("SELECT email FROM users WHERE id = ? AND deleting_at IS NOT NULL")
      .bind(userId)
      .first<{ email: string }>();
    // Without the users row the trigger cannot authorise any rewrite, and the
    // email is no longer knowable. The cascade only deletes the row after a
    // drive that left no residuals, which includes this step succeeding.
    if (!user) {
      logger.warn("Audit erasure skipped: no deleting users row", { userId });
      return ok(undefined);
    }
    const identifiers = [...new Set([userId, user.email])].filter(
      (value) => value !== "" && value !== DELETED_USER_SENTINEL,
    );
    for (const value of identifiers) {
      await db
        .prepare("UPDATE audit_log SET subject = ? WHERE subject = ?")
        .bind(DELETED_USER_SENTINEL, value)
        .run();
      await db
        .prepare(
          "UPDATE audit_log SET detail = replace(detail, json_quote(?), json_quote(?)) " +
            "WHERE instr(detail, json_quote(?)) > 0",
        )
        .bind(value, DELETED_USER_SENTINEL, value)
        .run();
    }
    logger.info("Erased user from audit subject and detail", { userId });
    return ok(undefined);
  } catch (error) {
    const appError = toAppError(error);
    logger.error("Failed to erase user from audit log", appError, { userId });
    return err(appError);
  }
}

interface OrgOwnerRow {
  id: string;
  owner_id: string;
}

interface OrgMemberIdRow {
  user_id: string;
}

/**
 * Resolve an org where `userId` is the sole owner (owner_id = userId): promote
 * a successor if the org has other members, else delete the empty org. Never
 * blocks erasure. Deterministic + idempotent: promotion picks the lowest
 * user_id among candidates so a re-drive reaches the same successor.
 */
async function resolveOrgOwnership(
  env: Env,
  org: OrgOwnerRow,
  userId: string,
  residuals: string[],
  logger: Logger,
): Promise<void> {
  const db = env.DB;

  // Prefer another admin; fall back to any other member. Lowest user_id wins so
  // concurrent drivers converge on the same successor. Exclude users who are
  // themselves being erased — promoting to a soon-to-be-deleted user would leave
  // the org with a dangling owner and no membership row to re-promote from.
  const nextAdmin = await db
    .prepare(
      "SELECT user_id FROM org_members WHERE org_id = ? AND role = 'admin' AND user_id != ? " +
        "AND user_id IN (SELECT id FROM users WHERE deleting_at IS NULL) " +
        "ORDER BY user_id ASC LIMIT 1",
    )
    .bind(org.id, userId)
    .first<OrgMemberIdRow>();

  let successor = nextAdmin?.user_id ?? null;
  if (!successor) {
    const nextMember = await db
      .prepare(
        "SELECT user_id FROM org_members WHERE org_id = ? AND user_id != ? " +
          "AND user_id IN (SELECT id FROM users WHERE deleting_at IS NULL) " +
          "ORDER BY user_id ASC LIMIT 1",
      )
      .bind(org.id, userId)
      .first<OrgMemberIdRow>();
    successor = nextMember?.user_id ?? null;
  }

  if (successor) {
    await db.prepare("UPDATE orgs SET owner_id = ? WHERE id = ?").bind(successor, org.id).run();
    logger.info("Promoted org successor during account erasure", { orgId: org.id, successor });
    // The erased owner is not named: their id is about to be anonymized, and
    // `previousOwner` in a detail blob would survive that rewrite.
    await recordAudit(db, logger, {
      action: "org.owner_transferred",
      actorType: "system",
      subject: org.id,
      orgId: org.id,
      detail: { via: "account.deleted", newOwnerId: successor },
    });
    return;
  }

  // No other members: the org is empty. Cascade its owned projects, then delete
  // the org and any residual membership/team/SSO rows so no orphan survives.
  logger.info("Deleting empty org during account erasure", { orgId: org.id });
  const projectsResult = await listProjects(env.STATE, logger);
  if (projectsResult.success) {
    for (const project of projectsResult.data) {
      if (project.ownerType !== "org" || project.ownerId !== org.id) continue;
      await cascadeOwnedProject(env, project, `org:${org.id}:`, residuals, logger);
    }
  } else {
    residuals.push(`org:${org.id}:project-list-failed`);
  }
  await db.prepare("DELETE FROM org_members WHERE org_id = ?").bind(org.id).run();
  await db
    .prepare("DELETE FROM team_members WHERE team_id IN (SELECT id FROM teams WHERE org_id = ?)")
    .bind(org.id)
    .run();
  await db.prepare("DELETE FROM teams WHERE org_id = ?").bind(org.id).run();
  // SSO children before the org row: scim_members hangs off the connection, so
  // it must go first or the connection delete would orphan its member mappings.
  // identities.connection_id is a soft reference (no FK) that can belong to
  // JIT-provisioned users who are no longer org members — null it, don't leave
  // it dangling at a deleted connection id.
  await db
    .prepare(
      "UPDATE identities SET connection_id = NULL WHERE connection_id IN (SELECT id FROM org_sso_connections WHERE org_id = ?)",
    )
    .bind(org.id)
    .run();
  // Removing a connection is a clean rollback, never a permanent lockout:
  // users its SCIM deactivated (possibly no longer org members) get their
  // accounts back before the mapping rows vanish — the same set-based helper
  // (with the cross-connection vote guard) as DELETE /api/orgs/:slug/sso
  // (src/routes/org-sso.ts). The erased user is excluded: their account is
  // being deleted anyway. org_id is UNIQUE, so the org has at most one
  // connection.
  const connectionRow = await db
    .prepare("SELECT id FROM org_sso_connections WHERE org_id = ?")
    .bind(org.id)
    .first<{ id: string }>();
  if (connectionRow) {
    const reenabled = await reenableUsersForConnectionRemoval(db, logger, connectionRow.id, {
      excludeUserId: userId,
    });
    if (!reenabled.success) {
      residuals.push(`org:${org.id}:scim-reenable-batch`);
      // Keep the connection, its active=0 votes, and the org row: deleting
      // them now would leave the users this connection disabled locked out
      // for good. The org survives, so a re-drive re-enters here and retries;
      // every step above is an idempotent delete.
      return;
    }
    await recordAudit(db, logger, {
      action: "sso.connection.deleted",
      actorType: "system",
      subject: org.id,
      orgId: org.id,
      detail: {
        via: "org.deleted",
        orgId: org.id,
        connectionId: connectionRow.id,
        reenabledUserIds: reenabled.data,
      },
    });
  }
  await db
    .prepare(
      "DELETE FROM scim_members WHERE connection_id IN (SELECT id FROM org_sso_connections WHERE org_id = ?)",
    )
    .bind(org.id)
    .run();
  await db.prepare("DELETE FROM org_sso_connections WHERE org_id = ?").bind(org.id).run();
  // The org's usage aggregate goes with the org, and ONLY on this branch: where
  // a successor was promoted above, the org survives and so must its
  // consumption — a change of owner is not a fresh monthly allowance.
  await db.prepare("DELETE FROM usage_periods WHERE owner_id = ?").bind(org.id).run();
  // ...and so does the org's enforcement counter, on this branch alone. The DO
  // is named `org:<id>`, never a bare id, so deleting one org can only reach
  // that org's own counter: a person who spent inside it was charged against
  // `user:<id>` (PRD §4a — the enforcement subject is the actor unless the org
  // is positively known to be paid), which is a different object this cannot
  // name. Purging a shared counter here would erase a stranger's allowance.
  const meterName = usageMeterName("org", org.id);
  if (
    !(await purgeDurableObject(
      durableObjectNamespace(env, "USAGE_METER"),
      meterName,
      "UsageMeter",
      logger,
    ))
  ) {
    // The orgs row is what a re-drive finds this org by (step 4 selects on
    // `owner_id`), so dropping it now would strand the counter permanently:
    // nothing would ever name `org:<id>` again, and the residual would name a
    // purge no run can retry. Retained instead, exactly as the users row is —
    // the org has no members and no projects left, and the residual keeps the
    // erasure job out of `completed` until the purge lands.
    residuals.push(`do:UsageMeter:${meterName}`);
    residuals.push(`org:${org.id}:row-retained-pending-residuals`);
    logger.warn("Org meter purge failed; retaining the org row for re-drive", {
      orgId: org.id,
      meterName,
    });
    return;
  }
  // The org's default policy (SI-388) goes with it. A failed delete is a
  // residual, not a stop: the key names only this org's id, which nothing
  // can be given again, so no other org could ever read it.
  try {
    await deleteOrgDefaultPolicy(env.STATE, org.id);
  } catch {
    residuals.push(`kv:${orgDefaultPolicyKey(org.id)}`);
  }
  // Its maximum token lifetime (SI-403) likewise, and for the same reason.
  try {
    await deleteOrgTokenLifetime(env.STATE, org.id);
  } catch {
    residuals.push(`kv:${orgTokenLifetimeKey(org.id)}`);
  }
  // Its credential refusals (SI-439) likewise.
  try {
    await deleteOrgCredentialRefusals(env.STATE, org.id);
  } catch {
    residuals.push(`kv:${orgCredentialRefusalPrefix(org.id)}*`);
  }
  await db.prepare("DELETE FROM orgs WHERE id = ?").bind(org.id).run();
  // The org's audit rows outlive it (the trail is append-only); this is the
  // last one, so instance admins can see why the org's history stops.
  await recordAudit(db, logger, {
    action: "org.deleted",
    actorType: "system",
    subject: org.id,
    orgId: org.id,
    detail: { via: "account.deleted" },
  });
}

/** Capture + cascade + verify one owned project, prefixing any residuals. */
async function cascadeOwnedProject(
  env: Env,
  project: ProjectEntry,
  prefix: string,
  residuals: string[],
  logger: Logger,
): Promise<void> {
  const captured = await captureDeletionTarget(env, project, logger);
  if (!captured.success) {
    residuals.push(`${prefix}${project.slug}:capture-failed`);
    return;
  }
  const cascade = await deleteProjectCascade(env, captured.data, logger);
  if (cascade.success) {
    for (const r of cascade.data.residuals) residuals.push(`${prefix}${project.slug}:${r}`);
  } else {
    residuals.push(`${prefix}${project.slug}:cascade:${cascade.error.code}`);
  }
  const verified = await verifyProjectDeleted(env, captured.data, logger);
  if (verified.success) {
    for (const r of verified.data.residuals) residuals.push(`${prefix}${project.slug}:${r}`);
  } else {
    residuals.push(`${prefix}${project.slug}:verify:${verified.error.code}`);
  }
}

/**
 * GDPR-grade account erasure. Order is load-bearing:
 *   1. delete owned projects (so only cross-project rows remain to anonymize),
 *   1b. remove IPs from the account's refused-address audit rows (SI-180),
 *   2. anonymize the remainder,
 *   3. drop agents / sessions / memberships / identities / SCIM mappings,
 *   4. resolve sole-owner orgs (promote or delete — never blocks),
 *   5. delete the users row LAST (frees email/username/token_hash/github_id
 *      uniques only once everything else is gone).
 * Every step is idempotent so a re-drive converges. Returns the residual set;
 * an empty set lets the job finish `completed`.
 */
export async function deleteAccountCascade(
  env: Env,
  userId: string,
  logger: Logger,
): Promise<Result<{ residuals: string[] }, AppError>> {
  const residuals: string[] = [];
  const db = env.DB;
  try {
    // 1) Owned (user) projects first.
    const projectsResult = await listProjects(env.STATE, logger);
    if (!projectsResult.success) {
      residuals.push("account:project-list-failed");
    } else {
      for (const project of projectsResult.data) {
        if (project.ownerType !== "user" || project.ownerId !== userId) continue;
        await cascadeOwnedProject(env, project, "project:", residuals, logger);
      }
    }

    // 1b) IPs and paths in this account's refused-address audit rows (SI-180),
    //     before step 2 rewrites the actor and step 3 deletes the agents: after
    //     either, a row can no longer be tied to this account. If it fails, the
    //     drive stops here, with the user row and the agents kept, so the
    //     re-drive can still find every row.
    const ipsScrubbed = await scrubErasedUserIps(db, userId, logger);
    if (!ipsScrubbed.success) {
      residuals.push(`account:audit-ips:${ipsScrubbed.error.code}`);
      residuals.push("account:user-row-retained-pending-residuals");
      logger.warn("Account erasure stopped before anonymizing; retaining user row for re-drive", {
        userId,
      });
      return ok({ residuals });
    }

    // 2) Anonymize the cross-project remainder.
    const anonymized = await anonymizeUserContributions(db, userId, logger);
    if (!anonymized.success) residuals.push(`account:anonymize:${anonymized.error.code}`);

    // 2b) The account's email in mirrored pull requests' recorded commit
    //     authors (SI-184), which org-owned projects keep. Read while the users
    //     row still exists; a re-drive reads it again. `deleting_at` is
    //     asserted first so an import running meanwhile leaves the email out
    //     (SI-196, `recordExternalImport`).
    await db
      .prepare("UPDATE users SET deleting_at = COALESCE(deleting_at, ?) WHERE id = ?")
      .bind(new Date().toISOString(), userId)
      .run();
    const account = await db
      .prepare("SELECT email FROM users WHERE id = ?")
      .bind(userId)
      .first<{ email: string | null }>();
    if (account?.email) {
      const authors = await eraseCommitAuthorEmail(db, logger, account.email);
      if (!authors.success) residuals.push(`account:commit-authors:${authors.error.code}`);
    }

    // 3) Agents, API tokens, sessions, memberships.
    //
    // `api_tokens.user_id` REFERENCES users(id), so leaving these behind makes
    // the final `DELETE FROM users` below throw — the cascade would record a
    // failure, retain the user row, and erasure would never complete for any
    // account that had ever minted a token (#254). They are credentials, so
    // they must go regardless: a row named "jane's macbook" outliving an
    // erasure request is itself a retention bug.
    //
    // External identities and SCIM rows must also go before the users row, so a
    // future signup by the same IdP subject is neither blocked nor hijacked by a
    // dangling mapping (#253).
    await db.prepare("DELETE FROM agents WHERE owner_id = ?").bind(userId).run();
    await db.prepare("DELETE FROM api_tokens WHERE user_id = ?").bind(userId).run();
    // Passkeys and recovery codes (#256) reference users(id) too, and are
    // authenticators tied to the person being erased.
    await deleteSecondFactorDataForUser(db, userId);
    // The agent-signup request that created this account, if any, still names
    // the email address it was sent to (migration 058).
    await db.prepare("DELETE FROM agent_signups WHERE user_id = ?").bind(userId).run();
    // The person's change email settings (SI-344, SI-354). The row references
    // users(id); the older KV record, where one is left, goes with it.
    await db.prepare("DELETE FROM change_notification_prefs WHERE user_id = ?").bind(userId).run();
    try {
      await env.STATE.delete(legacyChangeNotificationPrefsKey(userId));
    } catch {
      residuals.push("account:change-notification-settings");
    }
    // The person's stored GitHub authorization (migration 086): a credential
    // for their GitHub account, which must not outlive the account here. The
    // token is revoked at GitHub where it can be, and the row removed either way.
    if (!(await forgetConnection(env, userId, logger))) {
      residuals.push("account:github_connection");
    }
    // The owner-scoped usage aggregate (migration 054). Erasing the account is
    // the ONLY event that may clear it: `usage_periods` is deliberately outside
    // `PROJECT_SCOPED_TABLES` because an allowance a user can reset by deleting
    // the project that burned it is not an allowance. Here the subject itself is
    // going, so there is nothing left to bill and nothing left to enforce.
    await db.prepare("DELETE FROM usage_periods WHERE owner_id = ?").bind(userId).run();
    // The same subject's live counters. The DO is keyed on the ENFORCEMENT
    // subject (PRD §4a), which for a person is the person: everything this user
    // ran — including inside orgs they are merely a member of — was checked
    // against `user:<id>`, so erasing the account erases all of it while those
    // orgs keep their own rows and their own counters. A failure becomes a
    // residual, which retains the users row for a re-drive rather than
    // stranding a counter under a deleted account.
    const userMeterName = usageMeterName("user", userId);
    if (
      !(await purgeDurableObject(
        durableObjectNamespace(env, "USAGE_METER"),
        userMeterName,
        "UsageMeter",
        logger,
      ))
    ) {
      residuals.push(`do:UsageMeter:${userMeterName}`);
    }
    // The private-project charge index is keyed on the same subject and names
    // org projects this user created; it goes with the account.
    const charges = await deleteGaugeCharges(env.STATE, logger, userId);
    if (!charges.success) residuals.push(`account:gauge-charges:${charges.error.code}`);
    // Same reasoning, same trap: `oauth_tokens.user_id` and
    // `oauth_auth_codes.user_id` both REFERENCE users(id) (#349). An OAuth
    // grant is a live credential handed to an editor, so an erasure that left
    // one behind would both block the cascade and leave the account reachable.
    await deleteOAuthDataForUser(db, userId);
    const sessions = await deleteAllUserSessions(db, userId, logger);
    if (!sessions.success) residuals.push(`account:sessions:${sessions.error.code}`);
    await db.prepare("DELETE FROM org_members WHERE user_id = ?").bind(userId).run();
    // The invites this person sent and that are still unused (SI-274): they
    // leave every org here, so none of their invites may still admit anyone.
    // Withdrawn after the memberships go (SI-280): a new invite needs its
    // sender in the org in the same write, so none can land after this, and
    // one sent in a request that raced the deletion is withdrawn here too.
    // Each withdrawal gets its audit row in the same batch. A failure changes
    // nothing and is a residual, so the re-drive withdraws and audits them;
    // until then every acceptance path refuses an invite whose sender is no
    // longer in its org, so none of them admits anyone.
    try {
      await withdrawInvitesSentBy(db, userId, {
        actorType: "system",
        detail: { via: "account.deleted" },
      });
    } catch (error) {
      logger.error(
        "Could not withdraw a deleted account's org invites",
        error instanceof Error ? error : undefined,
        { userId },
      );
      residuals.push("account:org-invites");
    }
    await db.prepare("DELETE FROM team_members WHERE user_id = ?").bind(userId).run();
    const identities = await deleteIdentitiesForUser(db, logger, userId);
    if (!identities.success) residuals.push(`account:identities:${identities.error.code}`);
    await db.prepare("DELETE FROM scim_members WHERE user_id = ?").bind(userId).run();

    // 4) Sole-owner org fallback (after membership rows are gone so an empty org
    //    is correctly detected). Never blocks erasure.
    const ownedOrgs = await db
      .prepare("SELECT id, owner_id FROM orgs WHERE owner_id = ?")
      .bind(userId)
      .all<OrgOwnerRow>();
    for (const org of ownedOrgs.results) {
      await resolveOrgOwnership(env, org, userId, residuals, logger);
    }

    // 4b) The account's PostHog person and its events (SI-185), when a personal
    //     key is configured. A refusal (bad key, wrong project) is logged and
    //     does not hold the erasure back; a network error, timeout, rate limit
    //     or 5xx is a residual so the re-drive asks again.
    const posthog = await deletePostHogPerson(env, userId, logger);
    if (posthog === "failed") residuals.push("account:posthog-person");

    // 5) Audit subject/detail erasure (#425). After every step above, so a row
    //    the cascade itself wrote is covered too; before the users row goes,
    //    because the append-only trigger checks the rewrite against it.
    const auditErased = await eraseUserFromAuditLog(db, userId, logger);
    if (!auditErased.success) residuals.push(`account:audit-erasure:${auditErased.error.code}`);

    // 6) The user row LAST — and ONLY when erasure is fully complete. Deleting
    //    it while residuals remain would strand PII (project rows/repos) with the
    //    account gone and no user to re-drive against. Leaving it keeps the row
    //    (access already revoked via deleting_at) so a re-enqueued job finishes
    //    the job and then removes it. The `users` delete is itself idempotent.
    if (residuals.length === 0) {
      await db.prepare("DELETE FROM users WHERE id = ?").bind(userId).run();
    } else {
      residuals.push("account:user-row-retained-pending-residuals");
      logger.warn("Account erasure incomplete; retaining user row for re-drive", {
        userId,
        residualCount: residuals.length,
      });
    }

    return ok({ residuals });
  } catch (error) {
    const appError = toAppError(error);
    logger.error("Account deletion cascade failed", appError, { userId });
    return err(appError);
  }
}

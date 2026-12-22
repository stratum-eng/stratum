import type { PolicySource } from "../evaluation/policy-source";
import type { EvalResult } from "../evaluation/types";
import type { AppAuthorReason } from "../services/github-pr-author";
import type { Change, PromotionWaiting } from "../types";
import { AppError, NotFoundError } from "../utils/errors";
import { newId } from "../utils/ids";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";
import { TERMINAL_CHANGE_STATUSES } from "./change-evaluation";
import {
  type EvalRun,
  evalRunCostColumns,
  evalRunInlineReviewColumn,
  serializeOutcome,
  serializeReview,
  withEvalRunCost,
  withEvalRunOutcome,
} from "./eval-runs";
import { policyAbsentColumn, policySourceFromColumn } from "./policy-source-column";

interface ChangeRow {
  id: string;
  project: string;
  project_id: string | null;
  workspace: string;
  title?: string | null;
  description?: string | null;
  status: string;
  agent_id: string | null;
  eval_score: number | null;
  eval_passed: number | null;
  eval_reason: string | null;
  base_sha: string | null;
  fork_point_sha: string | null;
  evaluated_sha: string | null;
  evaluated_tree_oid: string | null;
  agent_model: string | null;
  agent_prompt_hash: string | null;
  workspace_head_sha: string | null;
  touches_protected_config: number | null;
  /** Migration 115; optional so an older row or fixture still maps. */
  touches_github_config?: number | null;
  /** Absent on databases from before migration 110. */
  policy_absent?: number | null;
  created_by_user_id: string | null;
  created_at: string;
  merged_at: string | null;
  github_owner: string | null;
  github_repo: string | null;
  github_branch: string | null;
  github_pr_number: number | null;
  github_pr_url: string | null;
  github_pr_state: string | null;
  github_pr_draft?: number | null;
  /** Added by migration 100 (SI-50). */
  github_pr_opened_as?: string | null;
  github_pr_author?: string | null;
  github_pr_opened_as_app_because?: string | null;
  github_head_sha: string | null;
  github_comment_id: number | null;
  promoted_at: string | null;
  promoted_by: string | null;
  /** Added by migration 087; optional so a row from an older schema maps. */
  promotion_count?: number | null;
  /** Added by migration 090 (SI-54). */
  promotion_waiting_since?: string | null;
  promotion_waiting_reason?: string | null;
  promotion_waiting_sha?: string | null;
  promotion_waiting_user_id?: string | null;
  promotion_notified_at?: string | null;
  promotion_reminded_at?: string | null;
  /** Added by migration 063; optional so a row from an older schema (or a
   * test fixture) still maps. */
  eval_run_id?: string | null;
  eval_requested_at?: string | null;
}

function rowToChange(row: ChangeRow): Change {
  const change: Change = {
    id: row.id,
    project: row.project,
    workspace: row.workspace,
    status: row.status as Change["status"],
    createdAt: row.created_at,
  };
  if (row.project_id !== null) change.projectId = row.project_id;
  if (row.agent_id !== null) change.agentId = row.agent_id;
  if (row.eval_score !== null) change.evalScore = row.eval_score;
  if (row.eval_passed !== null) change.evalPassed = row.eval_passed === 1;
  if (row.eval_reason !== null) change.evalReason = row.eval_reason;
  if (typeof row.title === "string") change.title = row.title;
  if (typeof row.description === "string") change.description = row.description;
  if (row.base_sha !== null) change.baseSha = row.base_sha;
  if (row.fork_point_sha !== null && row.fork_point_sha !== undefined) {
    change.forkPointSha = row.fork_point_sha;
  }
  if (row.evaluated_sha !== null) change.evaluatedSha = row.evaluated_sha;
  if (row.evaluated_tree_oid !== null) change.evaluatedTreeOid = row.evaluated_tree_oid;
  if (row.agent_model !== null) change.agentModel = row.agent_model;
  if (row.agent_prompt_hash !== null) change.agentPromptHash = row.agent_prompt_hash;
  if (row.workspace_head_sha !== null) change.workspaceHeadSha = row.workspace_head_sha;
  if (row.touches_protected_config !== null)
    change.touchesProtectedConfig = row.touches_protected_config === 1;
  if (row.touches_github_config != null)
    change.touchesGitHubConfig = row.touches_github_config === 1;
  if (row.policy_absent === 1) change.policyAbsent = true;
  const source = policySourceFromColumn(row.policy_absent);
  if (source !== undefined) change.policySource = source;
  if (row.created_by_user_id !== null) change.createdByUserId = row.created_by_user_id;
  if (row.merged_at !== null) change.mergedAt = row.merged_at;
  if (row.github_owner !== null) change.githubOwner = row.github_owner;
  if (row.github_repo !== null) change.githubRepo = row.github_repo;
  if (row.github_branch !== null) change.githubBranch = row.github_branch;
  if (row.github_pr_number !== null) change.githubPrNumber = row.github_pr_number;
  if (row.github_pr_url !== null) change.githubPrUrl = row.github_pr_url;
  if (row.github_pr_state !== null) change.githubPrState = row.github_pr_state;
  if (typeof row.github_pr_draft === "number") change.githubPrDraft = row.github_pr_draft === 1;
  Object.assign(change, prOpenerFromRow(row));
  if (row.github_head_sha !== null) change.githubHeadSha = row.github_head_sha;
  if (row.github_comment_id !== null) change.githubCommentId = row.github_comment_id;
  if (row.promoted_at !== null) change.promotedAt = row.promoted_at;
  if (row.promoted_by !== null) change.promotedBy = row.promoted_by;
  if (typeof row.promotion_count === "number") change.promotionCount = row.promotion_count;
  const waiting = promotionWaitingFromRow(row);
  if (waiting !== undefined) change.promotionWaiting = waiting;
  if (typeof row.eval_run_id === "string") change.evalRunId = row.eval_run_id;
  if (typeof row.eval_requested_at === "string") change.evalRequestedAt = row.eval_requested_at;
  return change;
}

/** The assignments that forget a change was waiting on a person to promote it. */
const PROMOTION_WAITING_CLEARED = [
  "promotion_waiting_since = NULL",
  "promotion_waiting_reason = NULL",
  "promotion_waiting_sha = NULL",
  "promotion_waiting_user_id = NULL",
  "promotion_waiting_url = NULL",
  "promotion_notified_at = NULL",
  "promotion_reminded_at = NULL",
  "promotion_notice_attempted_at = NULL",
] as const;

/** Every reason a promotion records for opening as the app (see AppAuthorReason). */
const APP_AUTHOR_REASONS: ReadonlySet<string> = new Set<AppAuthorReason>([
  "not_configured",
  "not_connected",
  "connection_expired",
  "refresh_in_progress",
  "unavailable",
  "github_refused",
]);

/**
 * Who the pull request was opened as (SI-50), from the row. A value the code
 * does not know is left out rather than passed to the page as a raw string.
 */
function prOpenerFromRow(
  row: ChangeRow,
): Pick<Change, "githubPrOpenedAs" | "githubPrAuthor" | "githubPrOpenedAsAppBecause"> {
  const openedAs = row.github_pr_opened_as;
  if (openedAs !== "user" && openedAs !== "app") return {};
  const reason = row.github_pr_opened_as_app_because;
  return {
    githubPrOpenedAs: openedAs,
    ...(typeof row.github_pr_author === "string" && row.github_pr_author !== ""
      ? { githubPrAuthor: row.github_pr_author }
      : {}),
    ...(openedAs === "app" && typeof reason === "string" && APP_AUTHOR_REASONS.has(reason)
      ? { githubPrOpenedAsAppBecause: reason as AppAuthorReason }
      : {}),
  };
}

function promotionWaitingFromRow(row: ChangeRow): PromotionWaiting | undefined {
  const reason = row.promotion_waiting_reason;
  if (
    typeof row.promotion_waiting_since !== "string" ||
    typeof row.promotion_waiting_sha !== "string" ||
    typeof row.promotion_waiting_user_id !== "string" ||
    (reason !== "github_workflows" && reason !== "protected_config")
  ) {
    return undefined;
  }
  const waiting: PromotionWaiting = {
    since: row.promotion_waiting_since,
    reason,
    sha: row.promotion_waiting_sha,
    userId: row.promotion_waiting_user_id,
  };
  if (typeof row.promotion_notified_at === "string") waiting.notifiedAt = row.promotion_notified_at;
  if (typeof row.promotion_reminded_at === "string") waiting.remindedAt = row.promotion_reminded_at;
  return waiting;
}

export async function createChange(
  db: D1Database,
  logger: Logger,
  opts: {
    project: string;
    // Globally-unique project UUID (from the KV ProjectEntry). Optional for
    // backward compatibility: callers that lack it write NULL, which the future
    // cascade-delete treats as a name-based (pre-migration) row.
    projectId?: string;
    workspace: string;
    title?: string;
    description?: string;
    agentId?: string;
    baseSha?: string;
    agentModel?: string;
    agentPromptHash?: string;
    /** Human author (acting user, or an agent's owner). Excluded from the
     * required-approval count so a change cannot be self-approved. */
    createdByUserId?: string;
    /**
     * Create the change already waiting on this evaluation run (#412), in
     * status `evaluating`, rather than `open`. One INSERT rather than an
     * INSERT and an UPDATE, so there is no window in which the row exists
     * with neither a verdict nor a run that will produce one.
     */
    evaluation?: { runId: string; requestedBy?: string };
  },
): Promise<Result<Change, AppError>> {
  const id = newId("chg");
  const createdAt = new Date().toISOString();
  const status: Change["status"] = opts.evaluation ? "evaluating" : "open";

  try {
    await db
      .prepare(
        "INSERT INTO changes (id, project, project_id, workspace, status, agent_id, base_sha, agent_model, agent_prompt_hash, created_by_user_id, created_at, eval_run_id, eval_requested_at, eval_requested_by, title, description) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        id,
        opts.project,
        opts.projectId ?? null,
        opts.workspace,
        status,
        opts.agentId ?? null,
        opts.baseSha ?? null,
        opts.agentModel ?? null,
        opts.agentPromptHash ?? null,
        opts.createdByUserId ?? null,
        createdAt,
        opts.evaluation?.runId ?? null,
        opts.evaluation ? createdAt : null,
        opts.evaluation?.requestedBy ?? null,
        opts.title ?? null,
        opts.description ?? null,
      )
      .run();

    const change: Change = {
      id,
      project: opts.project,
      workspace: opts.workspace,
      status,
      createdAt,
    };
    if (opts.evaluation) {
      change.evalRunId = opts.evaluation.runId;
      change.evalRequestedAt = createdAt;
    }
    if (opts.title !== undefined) change.title = opts.title;
    if (opts.description !== undefined) change.description = opts.description;
    if (opts.projectId !== undefined) change.projectId = opts.projectId;
    if (opts.agentId !== undefined) change.agentId = opts.agentId;
    if (opts.baseSha !== undefined) change.baseSha = opts.baseSha;
    if (opts.agentModel !== undefined) change.agentModel = opts.agentModel;
    if (opts.agentPromptHash !== undefined) change.agentPromptHash = opts.agentPromptHash;
    if (opts.createdByUserId !== undefined) change.createdByUserId = opts.createdByUserId;

    logger.debug("Change created", {
      changeId: id,
      project: opts.project,
      workspace: opts.workspace,
    });
    return ok(change);
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to create change",
            "DATABASE_ERROR",
            500,
            { operation: "createChange", project: opts.project },
          );
    logger.error("Failed to create change", appError, {
      project: opts.project,
      workspace: opts.workspace,
    });
    return err(appError);
  }
}

/** Fetch many changes in ONE query (avoids N round-trips for batch merge). */
export async function getChangesByIds(
  db: D1Database,
  logger: Logger,
  ids: string[],
): Promise<Result<Change[], AppError>> {
  if (ids.length === 0) return ok([]);
  try {
    const placeholders = ids.map(() => "?").join(", ");
    const result = await db
      .prepare(`SELECT * FROM changes WHERE id IN (${placeholders})`)
      .bind(...ids)
      .all<ChangeRow>();
    return ok((result.results ?? []).map(rowToChange));
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to get changes",
            "DATABASE_ERROR",
            500,
            { operation: "getChangesByIds" },
          );
    logger.error("Failed to get changes by ids", appError);
    return err(appError);
  }
}

export async function getChange(
  db: D1Database,
  logger: Logger,
  id: string,
): Promise<Result<Change, NotFoundError | AppError>> {
  try {
    const row = await db.prepare("SELECT * FROM changes WHERE id = ?").bind(id).first<ChangeRow>();

    if (!row) {
      const notFoundError = new NotFoundError("Change", id);
      logger.debug("Change not found", { changeId: id });
      return err(notFoundError);
    }

    logger.debug("Change retrieved", { changeId: id });
    return ok(rowToChange(row));
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to get change",
            "DATABASE_ERROR",
            500,
            { operation: "getChange", changeId: id },
          );
    logger.error("Failed to get change", appError, { changeId: id });
    return err(appError);
  }
}

export async function listChanges(
  db: D1Database,
  logger: Logger,
  project: string,
  status?: Change["status"],
  opts?: { projectId?: string; limit?: number },
): Promise<Result<Change[], AppError>> {
  try {
    // Scope by the canonical project_id when known, falling back to the free-form
    // name only for legacy rows whose project_id wasn't backfilled. Matching purely
    // on `project` would list a same-named project's changes in ANOTHER namespace.
    const scope = opts?.projectId
      ? {
          clause: "(project_id = ? OR (project_id IS NULL AND project = ?))",
          binds: [opts.projectId, project],
        }
      : { clause: "project = ?", binds: [project] };
    // Bound the result when a caller asks (the API routes do). Internal callers
    // that omit `limit` still get every row, so no in-process consumer breaks.
    const limitClause = opts?.limit !== undefined ? " LIMIT ?" : "";
    const limitBind = opts?.limit !== undefined ? [opts.limit] : [];
    const result = status
      ? await db
          .prepare(
            `SELECT * FROM changes WHERE ${scope.clause} AND status = ? ORDER BY created_at DESC${limitClause}`,
          )
          .bind(...scope.binds, status, ...limitBind)
          .all<ChangeRow>()
      : await db
          .prepare(
            `SELECT * FROM changes WHERE ${scope.clause} ORDER BY created_at DESC${limitClause}`,
          )
          .bind(...scope.binds, ...limitBind)
          .all<ChangeRow>();

    const changes = result.results.map(rowToChange);
    logger.debug("Changes listed", { project, status, count: changes.length });
    return ok(changes);
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to list changes",
            "DATABASE_ERROR",
            500,
            { operation: "listChanges", project, status },
          );
    logger.error("Failed to list changes", appError, { project, status });
    return err(appError);
  }
}

/**
 * Which project a change belongs to, for lookups that start from a GitHub
 * event (Stratum issue #20). Changes opened through the API or MCP store the
 * project's display name (`@ns/slug`) in `project` and its UUID in
 * `project_id`; webhook-created ones store the UUID in both. `project_id` is
 * the key. Rows from before it was backfilled (NULL `project_id`) are matched
 * by either form of `project`.
 */
export interface ChangeProjectScope {
  id: string;
  displayName: string;
}

const IN_PROJECT = "(project_id = ? OR (project_id IS NULL AND project IN (?, ?)))";

function inProjectBindings(scope: ChangeProjectScope): string[] {
  return [scope.id, scope.id, scope.displayName];
}

export async function getChangeByGitHubBranch(
  db: D1Database,
  logger: Logger,
  scope: ChangeProjectScope,
  branchName: string,
): Promise<Change | null> {
  try {
    // Newest first: a branch name can be reused by a later change.
    const row = await db
      .prepare(
        `SELECT * FROM changes WHERE github_branch = ? AND ${IN_PROJECT} ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(branchName, ...inProjectBindings(scope))
      .first<ChangeRow>();
    if (!row) return null;
    logger.debug("Change found by GitHub branch", {
      projectId: scope.id,
      branchName,
      changeId: row.id,
    });
    return rowToChange(row);
  } catch (error) {
    logger.error(
      "Failed to look up change by GitHub branch",
      error instanceof Error ? error : undefined,
      { projectId: scope.id, branchName },
    );
    return null;
  }
}

/**
 * A project's promoted changes that have a pull request, oldest promotion
 * first, for reconciling them with GitHub (Stratum issue #20).
 */
export async function listPromotedChanges(
  db: D1Database,
  logger: Logger,
  scope: ChangeProjectScope,
  limit: number,
  /**
   * List only changes after this one in promotion order (`promoted_at`, then
   * id), so a caller can page through a backlog longer than `limit` (SI-49).
   * A change with no `promoted_at` (a re-push can promote without one) counts
   * as `""`: first in order, and still a place a cursor can stand.
   */
  after?: { promotedAt: string; id: string },
): Promise<Result<Change[], AppError>> {
  try {
    const promotedAt = "COALESCE(promoted_at, '')";
    const cursor =
      after === undefined ? "" : ` AND (${promotedAt} > ? OR (${promotedAt} = ? AND id > ?))`;
    const result = await db
      .prepare(
        `SELECT * FROM changes WHERE status = 'promoted' AND github_pr_number IS NOT NULL AND ${IN_PROJECT}${cursor} ORDER BY ${promotedAt} ASC, id ASC LIMIT ?`,
      )
      .bind(
        ...inProjectBindings(scope),
        ...(after === undefined ? [] : [after.promotedAt, after.promotedAt, after.id]),
        limit,
      )
      .all<ChangeRow>();
    return ok((result.results ?? []).map(rowToChange));
  } catch (error) {
    const appError = new AppError(
      error instanceof Error ? error.message : "Failed to list promoted changes",
      "DATABASE_ERROR",
      500,
      { operation: "listPromotedChanges", projectId: scope.id },
    );
    logger.error("Failed to list promoted changes", appError);
    return err(appError);
  }
}

/**
 * The changes still open on one workspace, newest first, for a workspace
 * update to evaluate again (SI-132). Leaves out a final change (merged,
 * rejected, reverted) and an external pull request that was never imported,
 * which no evaluation may run on (#420).
 */
export async function listOpenChangesForWorkspace(
  db: D1Database,
  logger: Logger,
  scope: ChangeProjectScope,
  workspace: string,
  limit: number,
): Promise<Result<Change[], AppError>> {
  try {
    const result = await db
      .prepare(
        `SELECT * FROM changes WHERE workspace = ? AND status NOT IN ('merged', 'rejected', 'reverted', 'external') AND ${IN_PROJECT} ORDER BY created_at DESC LIMIT ?`,
      )
      .bind(workspace, ...inProjectBindings(scope), limit)
      .all<ChangeRow>();
    return ok((result.results ?? []).map(rowToChange));
  } catch (error) {
    const appError = new AppError(
      error instanceof Error ? error.message : "Failed to list a workspace's changes",
      "DATABASE_ERROR",
      500,
      { operation: "listOpenChangesForWorkspace", projectId: scope.id, workspace },
    );
    logger.error("Failed to list a workspace's open changes", appError);
    return err(appError);
  }
}

/**
 * Set or clear a change's title and description. A field left out is not
 * touched; `null` clears it. Returns the change as it now stands.
 */
export async function updateChangeText(
  db: D1Database,
  logger: Logger,
  id: string,
  text: { title?: string | null; description?: string | null },
): Promise<Result<Change, NotFoundError | AppError>> {
  const assignments: string[] = [];
  const bindings: unknown[] = [];
  if (text.title !== undefined) {
    assignments.push("title = ?");
    bindings.push(text.title);
  }
  if (text.description !== undefined) {
    assignments.push("description = ?");
    bindings.push(text.description);
  }
  try {
    if (assignments.length > 0) {
      await db
        .prepare(`UPDATE changes SET ${assignments.join(", ")} WHERE id = ?`)
        .bind(...bindings, id)
        .run();
    }
  } catch (error) {
    const appError = new AppError(
      error instanceof Error ? error.message : "Failed to update change",
      "DATABASE_ERROR",
      500,
      { operation: "updateChangeText", changeId: id },
    );
    logger.error("Failed to update change text", appError, { changeId: id });
    return err(appError);
  }
  return getChange(db, logger, id);
}

export interface UpdateChangeStatusOpts {
  /** The base commit the evaluation actually ran against. Re-evaluation re-pins
   * it for the same reason it re-pins `evaluatedSha`: the merge gate compares
   * `change.baseSha` against the current project head under
   * `merge.requireFreshBase`, so leaving it at its creation-time value means a
   * re-evaluated change stays STALE_BASE forever and re-evaluation can never
   * clear it. */
  baseSha?: string;
  /** The commit the evaluated diff starts from. See `Change.forkPointSha`. */
  forkPointSha?: string;
  evalScore?: number;
  evalPassed?: boolean;
  evalReason?: string;
  evaluatedSha?: string;
  evaluatedTreeOid?: string;
  workspaceHeadSha?: string;
  touchesProtectedConfig?: boolean;
  touchesGitHubConfig?: boolean;
  policyAbsent?: boolean;
  /** Which policy ran (SI-388); stored in `policy_absent` with it. */
  policySource?: PolicySource;
  mergedAt?: string;
  githubOwner?: string;
  githubRepo?: string;
  githubBranch?: string;
  githubPrNumber?: number;
  githubPrUrl?: string;
  githubPrState?: string;
  githubPrDraft?: boolean;
  /** Who the pull request was opened as (SI-50). Null clears a stale value. */
  githubPrOpenedAs?: "user" | "app" | null;
  githubPrAuthor?: string | null;
  githubPrOpenedAsAppBecause?: AppAuthorReason | null;
  githubHeadSha?: string;
  promotedAt?: string;
  promotedBy?: string;
  /** The evaluation run this verdict came from, and when it started. */
  evalRunId?: string;
  evalRequestedAt?: string;
  /**
   * Not a column. Lets a non-terminal status overwrite `evaluating` — only the
   * inline evaluation paths, which ARE the verdict, may set it. See
   * {@link STATUSES_ALLOWED_FROM_EVALUATING}.
   */
  allowFromEvaluating?: boolean;
}

/**
 * Statuses that may replace `evaluating` through an ordinary status write.
 *
 * Every other transition out of `evaluating` belongs to the run that is
 * pending (#412): a review approving the change, a promotion, a GitHub review
 * marking it needs_changes — each read the status before a re-evaluation moved
 * it to `evaluating`, and landing after would both make the change mergeable
 * with no verdict and orphan the run, whose write is conditional on the status
 * still being `evaluating`. Those writes are therefore guarded to leave an
 * evaluating row alone. Closing or merging a change is final and wins over a
 * pending run, which then finds the row moved on and records nothing.
 */
const STATUSES_ALLOWED_FROM_EVALUATING: readonly Change["status"][] = [
  "evaluating",
  "rejected",
  "merged",
  "reverted",
];

/** The change is not in a status it can no longer be re-evaluated from. */
const NOT_TERMINAL = `status NOT IN (${TERMINAL_CHANGE_STATUSES.map((status) => `'${status}'`).join(", ")})`;

/** A SQL predicate on `changes` with its positional bindings. */
interface Guard {
  sql: string;
  bindings: unknown[];
}

/**
 * The guard an inline re-evaluation's verdict is written under.
 *
 * `promoted` is re-evaluatable (Stratum issue #2), but a promotion that LANDS
 * while an inline run is in flight must still win: writing `accepted` over it
 * would hide a pull request that exists, and pin `evaluatedSha` to a revision
 * older than the one just published. So for a run that began on a promoted
 * change, no promotion may have been recorded since (`promotion_count`, which
 * every write to `promoted` increments, even one re-publishing the same
 * revision), whatever the status is now; and if the change is still
 * `promoted`, its published head must be unchanged.
 *
 * And a later-started evaluation's verdict, once recorded, stands: an older run
 * that finishes after it is refused (`eval_requested_at`, which every verdict
 * records as its run's start). Two runs of the same revision can disagree, so
 * the revision alone cannot tell them apart.
 *
 * Checked inside the write, so it is atomic with it.
 */
function recordableUnder(
  fromPromoted: boolean,
  promotion: PromotionSeen | undefined,
  run: InlineRun | undefined,
): Guard {
  const sql = [NOT_TERMINAL];
  const bindings: unknown[] = [];
  if (fromPromoted) {
    sql.push("promotion_count = ?", "(status != 'promoted' OR github_head_sha IS ?)");
    bindings.push(promotion?.count ?? 0, promotion?.headSha ?? null);
  } else {
    sql.push("status != 'promoted'");
  }
  if (run !== undefined) {
    // Not started after this run, in run-order's `startedAfter` order: the
    // start time, then the run id, so two runs started in the same millisecond
    // still agree on which is later.
    sql.push(
      "(eval_requested_at IS NULL OR eval_requested_at < ? OR (eval_requested_at = ? AND (eval_run_id IS NULL OR eval_run_id <= ?)))",
    );
    bindings.push(run.startedAt, run.startedAt, run.id);
  }
  return { sql: sql.join(" AND "), bindings };
}

/**
 * A request for changes reached the change while this inline run was in
 * progress (SI-6), so its passing verdict must not erase it. Inline evaluation
 * does not hold the change in `evaluating`, so the request moved it to
 * `needs_changes` and the verdict would otherwise write `accepted` over it.
 *
 * Read inside the verdict's write, from `changes_requested_at`, which every
 * request for changes sets, a GitHub "changes requested" review included
 * (SI-112). A request at or after this run's start holds it back; one made
 * before it started is what the run was asked to settle. Each run compares
 * against its own start, so overlapping runs cannot hide a request from each
 * other. A tie counts as during the run: holding a pass back is the safe way
 * to be wrong.
 */
function requestedDuringRun(run: InlineRun | undefined): Guard {
  // No caller records a verdict without its run; without one, only the queued
  // path's flag can say anything.
  if (run === undefined) return { sql: "changes_requested_during_eval = 1", bindings: [] };
  return {
    // A flagged change with no time got its request from code older than the
    // column (an isolate still serving during an upgrade). Its time is unknown,
    // so it holds this run back, and the verdict records its own time as the
    // request's (`stampUnstampedAt`): every run already in progress started
    // before that, so it holds them back too, and no run started later.
    sql: "((changes_requested_at IS NOT NULL AND changes_requested_at >= ?) OR (changes_requested_at IS NULL AND changes_requested_during_eval = 1))",
    bindings: [run.startedAt],
  };
}

/** An inline evaluation's identity: recorded with its verdict. */
export interface InlineRun {
  id: string;
  /** ISO time the run started. A verdict from a run started later wins. */
  startedAt: string;
}

/** The promotion an inline re-evaluation began under. */
export interface PromotionSeen {
  /** The change's `promotionCount` when the evaluation began. */
  count: number;
  /** Its `githubHeadSha` then. */
  headSha?: string;
}

/**
 * Build (without running) the `UPDATE changes` statement for a status/opts
 * transition. Shared by `updateChangeStatus` and the atomic
 * `recordReevaluation` batch below (#238, issue #5) so both paths update
 * with the exact same column mapping.
 */
function buildUpdateChangeStatusStatement(
  db: D1Database,
  id: string,
  status: Change["status"],
  opts?: UpdateChangeStatusOpts,
  /**
   * Refuse the write unless the row matches this extra predicate (a terminal
   * change, a promotion that landed meanwhile). Only `recordReevaluation`
   * sets it: its zero-row result is read there as "finalized", which
   * `updateChangeStatus` would misreport as an evaluation pending.
   */
  onlyWhere?: Guard,
  /**
   * Only `recordReevaluation` sets it. A passing verdict then lands as
   * `needs_changes` instead when a request for changes reached the change
   * while its run was in progress (SI-6); see `requestedDuringRun`.
   */
  heldBackBy?: Guard,
  /**
   * With `heldBackBy`: the verdict's own time, recorded as the request's time
   * on a change flagged with none (SI-112). The request may have come in during
   * any run in progress, and all of them started before now, so it holds them
   * back too; a run started afterwards is not held.
   */
  stampUnstampedAt?: string,
): D1PreparedStatement {
  const holdBack = heldBackBy !== undefined && status === "accepted";
  const assignments = [
    holdBack
      ? `status = CASE WHEN ${heldBackBy.sql} THEN 'needs_changes' ELSE ? END`
      : "status = ?",
  ];
  const bindings: unknown[] = holdBack ? [...heldBackBy.bindings, status] : [status];
  if (stampUnstampedAt !== undefined) {
    assignments.push(
      "changes_requested_at = CASE WHEN changes_requested_at IS NULL AND changes_requested_during_eval = 1 THEN ? ELSE changes_requested_at END",
    );
    bindings.push(stampUnstampedAt);
  }

  const addOptional = (column: string, value: unknown) => {
    if (value === undefined) return;
    assignments.push(`${column} = ?`);
    bindings.push(value);
  };

  addOptional("base_sha", opts?.baseSha);
  addOptional("fork_point_sha", opts?.forkPointSha);
  addOptional("eval_score", opts?.evalScore);
  addOptional(
    "eval_passed",
    opts?.evalPassed !== undefined ? (opts.evalPassed ? 1 : 0) : undefined,
  );
  addOptional("eval_reason", opts?.evalReason);
  addOptional("evaluated_sha", opts?.evaluatedSha);
  addOptional("evaluated_tree_oid", opts?.evaluatedTreeOid);
  addOptional("workspace_head_sha", opts?.workspaceHeadSha);
  addOptional(
    "touches_protected_config",
    opts?.touchesProtectedConfig !== undefined ? (opts.touchesProtectedConfig ? 1 : 0) : undefined,
  );
  addOptional(
    "touches_github_config",
    opts?.touchesGitHubConfig !== undefined ? (opts.touchesGitHubConfig ? 1 : 0) : undefined,
  );
  addOptional("policy_absent", policyAbsentColumn(opts ?? {}));
  addOptional("merged_at", opts?.mergedAt);
  addOptional("github_owner", opts?.githubOwner);
  addOptional("github_repo", opts?.githubRepo);
  addOptional("github_branch", opts?.githubBranch);
  addOptional("github_pr_number", opts?.githubPrNumber);
  addOptional("github_pr_url", opts?.githubPrUrl);
  addOptional("github_pr_state", opts?.githubPrState);
  addOptional(
    "github_pr_draft",
    opts?.githubPrDraft !== undefined ? (opts.githubPrDraft ? 1 : 0) : undefined,
  );
  addOptional("github_pr_opened_as", opts?.githubPrOpenedAs);
  addOptional("github_pr_author", opts?.githubPrAuthor);
  addOptional("github_pr_opened_as_app_because", opts?.githubPrOpenedAsAppBecause);
  addOptional("github_head_sha", opts?.githubHeadSha);
  addOptional("promoted_at", opts?.promotedAt);
  addOptional("promoted_by", opts?.promotedBy);
  addOptional("eval_run_id", opts?.evalRunId);
  addOptional("eval_requested_at", opts?.evalRequestedAt);
  // Counted on every write that marks the change promoted, so a re-evaluation
  // can tell that a promotion happened while it ran, even one that published
  // the same revision again (see `recordableUnder`).
  if (status === "promoted") {
    assignments.push("promotion_count = promotion_count + 1");
    // Promoted: nothing waits on a person any more (SI-54).
    assignments.push(...PROMOTION_WAITING_CLEARED);
  }

  bindings.push(id);

  const guard =
    opts?.allowFromEvaluating === true || STATUSES_ALLOWED_FROM_EVALUATING.includes(status)
      ? ""
      : " AND status != 'evaluating'";
  const terminalGuard = onlyWhere !== undefined ? ` AND ${onlyWhere.sql}` : "";
  if (onlyWhere !== undefined) bindings.push(...onlyWhere.bindings);
  return db
    .prepare(`UPDATE changes SET ${assignments.join(", ")} WHERE id = ?${guard}${terminalGuard}`)
    .bind(...bindings);
}

/** The error a status write held back by a pending run reports (#412). */
export function evaluationPendingError(changeId: string): AppError {
  return new AppError("Evaluation is still pending", "EVALUATION_PENDING", 409, { changeId });
}

/** A change's GitHub PR link: written without touching its status. */
export type GithubPrLink = Pick<
  UpdateChangeStatusOpts,
  | "githubOwner"
  | "githubRepo"
  | "githubBranch"
  | "githubPrNumber"
  | "githubPrUrl"
  | "githubPrState"
  | "githubPrDraft"
  | "githubPrOpenedAs"
  | "githubPrAuthor"
  | "githubPrOpenedAsAppBecause"
  | "githubHeadSha"
>;

/**
 * Record a change's GitHub PR link and nothing else.
 *
 * The link describes a PR that exists on GitHub whatever state the change is
 * in, so it is never subject to the evaluating guard a status write is. A
 * promotion whose status write a pending run held back records the link
 * through here, so the next promotion re-pushes to that PR instead of opening
 * a second one.
 */
export async function recordGithubPrLink(
  db: D1Database,
  logger: Logger,
  id: string,
  link: GithubPrLink,
): Promise<Result<void, AppError>> {
  const set = githubPrLinkColumns(link);
  if (set.length === 0) return ok(undefined);
  try {
    await db
      .prepare(
        `UPDATE changes SET ${set.map(([column]) => `${column} = ?`).join(", ")} WHERE id = ?`,
      )
      .bind(...set.map(([, value]) => value), id)
      .run();
    logger.debug("GitHub PR link recorded", { changeId: id });
    return ok(undefined);
  } catch (error) {
    const appError = new AppError(
      error instanceof Error ? error.message : "Failed to record GitHub PR link",
      "DATABASE_ERROR",
      500,
      { operation: "recordGithubPrLink", changeId: id },
    );
    logger.error("Failed to record GitHub PR link", appError, { changeId: id });
    return err(appError);
  }
}

/** A GitHub PR link that names its pull request: repository and number. */
export type NamedGithubPrLink = GithubPrLink &
  Required<Pick<GithubPrLink, "githubOwner" | "githubRepo" | "githubPrNumber">>;

/**
 * Record a change's link to a pull request unless the change already records
 * that very pull request (same repository, same number), and answer whether
 * this write is the one that linked it (SI-393).
 *
 * The test and the write are one statement, so of two promotions racing to
 * link the same pull request, both having read the change before either wrote,
 * exactly one gets `linked: true`: the second finds the link already there and
 * writes nothing. Only that one announces `change.promoted`. Like
 * {@link recordGithubPrLink}, it is never held by a pending run.
 */
export async function claimGithubPrLink(
  db: D1Database,
  logger: Logger,
  id: string,
  link: NamedGithubPrLink,
): Promise<Result<{ linked: boolean }, AppError>> {
  const set = githubPrLinkColumns(link);
  try {
    const result = await db
      .prepare(
        `UPDATE changes SET ${set.map(([column]) => `${column} = ?`).join(", ")} WHERE id = ? AND NOT (github_owner IS ? AND github_repo IS ? AND github_pr_number IS ?)`,
      )
      .bind(
        ...set.map(([, value]) => value),
        id,
        link.githubOwner,
        link.githubRepo,
        link.githubPrNumber,
      )
      .run();
    const linked = (result?.meta?.changes ?? 0) > 0;
    logger.debug("GitHub PR link claimed", { changeId: id, linked });
    return ok({ linked });
  } catch (error) {
    const appError = new AppError(
      error instanceof Error ? error.message : "Failed to record GitHub PR link",
      "DATABASE_ERROR",
      500,
      { operation: "claimGithubPrLink", changeId: id },
    );
    logger.error("Failed to claim GitHub PR link", appError, { changeId: id });
    return err(appError);
  }
}

/** The columns a PR link writes, leaving out the fields it does not set. */
function githubPrLinkColumns(link: GithubPrLink): Array<[string, unknown]> {
  const columns: Array<[string, unknown]> = [
    ["github_owner", link.githubOwner],
    ["github_repo", link.githubRepo],
    ["github_branch", link.githubBranch],
    ["github_pr_number", link.githubPrNumber],
    ["github_pr_url", link.githubPrUrl],
    ["github_pr_state", link.githubPrState],
    [
      "github_pr_draft",
      link.githubPrDraft !== undefined ? (link.githubPrDraft ? 1 : 0) : undefined,
    ],
    ["github_pr_opened_as", link.githubPrOpenedAs],
    ["github_pr_author", link.githubPrAuthor],
    ["github_pr_opened_as_app_because", link.githubPrOpenedAsAppBecause],
    ["github_head_sha", link.githubHeadSha],
  ];
  return columns.filter(([, value]) => value !== undefined);
}

/**
 * Update a change's status (and any optional pinned fields) as a single,
 * non-batched write. Callers that also need stale approvals dismissed in the
 * same transaction should use recordReevaluation below instead.
 */
export async function updateChangeStatus(
  db: D1Database,
  logger: Logger,
  id: string,
  status: Change["status"],
  opts?: UpdateChangeStatusOpts,
): Promise<Result<void, NotFoundError | AppError>> {
  try {
    // First check if the change exists
    const existingRow = await db
      .prepare("SELECT id FROM changes WHERE id = ?")
      .bind(id)
      .first<{ id: string }>();
    if (!existingRow) {
      const notFoundError = new NotFoundError("Change", id);
      logger.debug("Change not found for update", { changeId: id });
      return err(notFoundError);
    }

    const result = await buildUpdateChangeStatusStatement(db, id, status, opts).run();
    // The row exists, so a zero-row write means the evaluating guard held it:
    // a run began between the caller's read and this write. Report it rather
    // than answer success for a write that never landed — a caller carrying
    // data alongside the status (a promotion's PR link) must not lose it.
    if (result?.meta?.changes === 0) {
      logger.info("Change status write held: evaluation pending", { changeId: id, status });
      return err(evaluationPendingError(id));
    }

    logger.debug("Change status updated", { changeId: id, status, opts });
    return ok(undefined);
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to update change status",
            "DATABASE_ERROR",
            500,
            { operation: "updateChangeStatus", changeId: id, status },
          );
    logger.error("Failed to update change status", appError, { changeId: id, status });
    return err(appError);
  }
}

export interface RecordReevaluationArgs {
  changeId: string;
  evalRuns: Array<{ evaluatorType: string; result: EvalResult }>;
  /**
   * Drop stale 'approve' verdicts as part of the same write (#193). They are
   * also dropped whenever the row this verdict replaces pins another evaluated
   * revision or base than `opts` does: the caller decides from the row it read
   * at entry, and an overlapping evaluation may have re-pinned it since.
   */
  dismissApprovals: boolean;
  /**
   * The change was `promoted` when this evaluation began, so its verdict may
   * replace `promoted` (Stratum issue #2). False refuses the write if a
   * promotion landed while the evaluation ran.
   */
  fromPromoted?: boolean;
  /**
   * With `fromPromoted`: the promotion the evaluation began under. Any
   * promotion meanwhile changes it, and the verdict is then not written over
   * that promotion.
   */
  promotion?: PromotionSeen;
  /**
   * This run's identity. Recorded with the verdict, and the verdict is refused
   * if one from a run that started later has already been recorded.
   */
  run?: InlineRun;
  status: Change["status"];
  /** `allowFromEvaluating` is always set here; see `recordReevaluation`. */
  opts: Omit<UpdateChangeStatusOpts, "allowFromEvaluating">;
}

export interface RecordReevaluationResult {
  /**
   * False when nothing was written: the change was merged, rejected or
   * reverted while it was being evaluated, or promoted when it was not
   * promoted before. Its status, its runs and its
   * approvals are then exactly as that decision left them.
   */
  applied: boolean;
  runs: EvalRun[];
  dismissedReviewerIds: string[];
}

/**
 * Record an inline re-evaluation's verdict: its `eval_runs` rows, any approval
 * dismissal, and the change's status and pins, as ONE D1 batch, every statement
 * conditional on the change not having reached a terminal status.
 *
 * Two reasons, both from Stratum issue #5. Written separately, the runs could
 * land and the verdict fail, after which everything that reads "the latest
 * round" (the merge gate, the change page, the verdict posted to GitHub) pairs
 * the old verdict with the new results. And inline evaluation does not hold the
 * change in `evaluating` while it runs, so a promotion (or merge, or reject)
 * can land meanwhile; an unconditional write would then replace `promoted`
 * with `accepted` under a pull request that exists.
 *
 * The guard sits on the INSERTs and the DELETE as well as the UPDATE, as in
 * `finalizeEvaluationRun`: the batch runs in order inside one transaction, so
 * every statement sees the same answer and a refused verdict leaves no rows.
 *
 * And, as `finalizeEvaluationRun` does for a queued run, a passing verdict
 * lands as `needs_changes` when a request for changes reached the change while
 * this run was in progress (SI-6, `requestedDuringRun`). Its runs and score
 * are recorded as they came out.
 */
export async function recordReevaluation(
  db: D1Database,
  logger: Logger,
  args: RecordReevaluationArgs,
): Promise<Result<RecordReevaluationResult, AppError>> {
  const { changeId } = args;
  const recordable = recordableUnder(args.fromPromoted === true, args.promotion, args.run);
  try {
    const ranAt = new Date().toISOString();
    // The shape `recordEvalRuns` writes, so the merge gate reads it the same,
    // ending in the run's id when it has one: the round is then the run's, and
    // a report rebuilt from storage can find the results of the verdict that
    // stands (`roundOfRun`) rather than whichever round sorts last.
    const roundId = `${ranAt}#${args.run?.id ?? newId("evr")}`;
    const insert = db.prepare(
      `INSERT INTO eval_runs (id, change_id, evaluator_type, score, passed, reason, issues, ran_at, round_id, llm_tokens, llm_tokens_estimated, usd_micros, llm_model, review, inline_review, outcome) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM changes WHERE id = ? AND ${recordable.sql})`,
    );
    const runs: EvalRun[] = [];
    const statements: D1PreparedStatement[] = [];
    for (const { evaluatorType, result } of args.evalRuns) {
      const id = newId("evl");
      const run: EvalRun = {
        id,
        changeId,
        evaluatorType,
        score: result.score,
        passed: result.passed,
        reason: result.reason,
        ranAt,
        roundId,
      };
      if (result.issues !== undefined) run.issues = result.issues;
      withEvalRunCost(run, result);
      if (result.review !== undefined) run.review = result.review;
      if (result.inlineReview !== undefined) run.inlineReview = result.inlineReview;
      withEvalRunOutcome(run, evaluatorType, result);
      runs.push(run);
      statements.push(
        insert.bind(
          id,
          changeId,
          evaluatorType,
          result.score,
          result.passed ? 1 : 0,
          result.reason,
          result.issues !== undefined ? JSON.stringify(result.issues) : null,
          ranAt,
          roundId,
          ...evalRunCostColumns(result),
          serializeReview(result),
          evalRunInlineReviewColumn(result),
          serializeOutcome(evaluatorType, result),
          changeId,
          ...recordable.bindings,
        ),
      );
    }

    // Approvals were given for the pins on the row this verdict replaces,
    // which is read here, inside the batch and before the UPDATE re-pins it:
    // a row with no recorded pin keeps them, as the route does for legacy
    // rows.
    const repins: Guard = { sql: "", bindings: [] };
    const pinMoves: string[] = [];
    if (args.opts.evaluatedSha !== undefined) {
      pinMoves.push("(evaluated_sha IS NOT NULL AND evaluated_sha != ?)");
      repins.bindings.push(args.opts.evaluatedSha);
    }
    if (args.opts.baseSha !== undefined) {
      pinMoves.push("(base_sha IS NOT NULL AND base_sha != ?)");
      repins.bindings.push(args.opts.baseSha);
    }
    repins.sql = pinMoves.join(" OR ");
    const dismissIndex = args.dismissApprovals || repins.sql !== "" ? statements.length : -1;
    if (dismissIndex >= 0) {
      const stale = args.dismissApprovals ? "" : ` AND (${repins.sql})`;
      statements.push(
        db
          .prepare(
            `DELETE FROM change_reviews WHERE change_id = ? AND verdict = 'approve' AND EXISTS (SELECT 1 FROM changes WHERE id = ? AND ${recordable.sql}${stale}) RETURNING reviewer_id`,
          )
          .bind(
            changeId,
            changeId,
            ...recordable.bindings,
            ...(args.dismissApprovals ? [] : repins.bindings),
          ),
      );
    }

    const updateIndex = statements.length;
    // `allowFromEvaluating` because the INSERTs and the DELETE above do not
    // test for `evaluating`: all four must agree, or a refused verdict would
    // still commit its rows. This IS the verdict, so replacing `evaluating`
    // (a run whose queue has since been unbound) is what it should do.
    statements.push(
      buildUpdateChangeStatusStatement(
        db,
        changeId,
        args.status,
        {
          ...args.opts,
          ...(args.run !== undefined
            ? { evalRunId: args.run.id, evalRequestedAt: args.run.startedAt }
            : {}),
          allowFromEvaluating: true,
        },
        recordable,
        requestedDuringRun(args.run),
        args.run ? new Date().toISOString() : undefined,
      ),
    );

    const results = await db.batch<{ reviewer_id?: string }>(statements);
    const applied = (results[updateIndex]?.meta?.changes ?? 0) > 0;
    const dismissedReviewerIds =
      dismissIndex >= 0
        ? (results[dismissIndex]?.results ?? []).flatMap((row) =>
            row.reviewer_id !== undefined ? [row.reviewer_id] : [],
          )
        : [];
    if (!applied) {
      logger.info("Re-evaluation discarded: the change reached a final status meanwhile", {
        changeId,
      });
      return ok({ applied: false, runs: [], dismissedReviewerIds: [] });
    }
    logger.debug("Re-evaluation recorded", { changeId, runs: runs.length });
    return ok({ applied: true, runs, dismissedReviewerIds });
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to record re-evaluation",
            "DATABASE_ERROR",
            500,
            { operation: "recordReevaluation", changeId },
          );
    logger.error("Failed to record re-evaluation", appError, { changeId });
    return err(appError);
  }
}

/**
 * Build the `markChangeMerged` options that carry a change's eval result through
 * to the merged row. Shared by all four merge call sites (cold route, merge
 * queue, and both RepoDO paths) so a new eval field is added in exactly one
 * place, not four.
 */
export function mergeTransitionOpts(
  change: Pick<Change, "evalScore" | "evalPassed" | "evalReason">,
  mergedAt: string,
): { evalScore?: number; evalPassed?: boolean; evalReason?: string; mergedAt: string } {
  return {
    ...(change.evalScore !== undefined ? { evalScore: change.evalScore } : {}),
    ...(change.evalPassed !== undefined ? { evalPassed: change.evalPassed } : {}),
    ...(change.evalReason !== undefined ? { evalReason: change.evalReason } : {}),
    mergedAt,
  };
}

/**
 * Transition a change to `merged` as a single atomic compare-and-swap:
 * `UPDATE ... WHERE id = ? AND status != 'merged'`. Returns
 * `{ transitioned: false }` when the row was already `merged` — i.e. a concurrent
 * merger (another request, or an interleaved Durable Object invocation) already
 * won the transition. Callers emit `change.merged` and record post-merge
 * bookkeeping ONLY when `transitioned` is true, so exactly one merge of a change
 * fires exactly one event no matter how many requests race.
 */
export async function markChangeMerged(
  db: D1Database,
  logger: Logger,
  id: string,
  opts?: {
    evalScore?: number;
    evalPassed?: boolean;
    evalReason?: string;
    mergedAt?: string;
    /** The pull request's state, written in the same statement as the merge (SI-49). */
    githubPrState?: string;
  },
): Promise<Result<{ transitioned: boolean }, NotFoundError | AppError>> {
  try {
    const existingRow = await db
      .prepare("SELECT id FROM changes WHERE id = ?")
      .bind(id)
      .first<{ id: string }>();
    if (!existingRow) {
      logger.debug("Change not found for merge transition", { changeId: id });
      return err(new NotFoundError("Change", id));
    }

    const assignments = ["status = 'merged'"];
    const bindings: unknown[] = [];
    const addOptional = (column: string, value: unknown) => {
      if (value === undefined) return;
      assignments.push(`${column} = ?`);
      bindings.push(value);
    };
    addOptional("eval_score", opts?.evalScore);
    addOptional(
      "eval_passed",
      opts?.evalPassed !== undefined ? (opts.evalPassed ? 1 : 0) : undefined,
    );
    addOptional("eval_reason", opts?.evalReason);
    addOptional("merged_at", opts?.mergedAt ?? new Date().toISOString());
    addOptional("github_pr_state", opts?.githubPrState);
    bindings.push(id);

    // A reverted change stays reverted: a late reconcile or a replayed event
    // that still sees the old merge must not bring it back (SI-49).
    const result = await db
      .prepare(
        `UPDATE changes SET ${assignments.join(", ")} WHERE id = ? AND status NOT IN ('merged', 'reverted')`,
      )
      .bind(...bindings)
      .run();
    const transitioned = (result.meta?.changes ?? 0) > 0;
    logger.debug("Change merge transition", { changeId: id, transitioned });
    return ok({ transitioned });
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to mark change merged",
            "DATABASE_ERROR",
            500,
            { operation: "markChangeMerged", changeId: id },
          );
    logger.error("Failed to mark change merged", appError, { changeId: id });
    return err(appError);
  }
}

/** The outbox row a pull request's closing records with its change (SI-283). */
export interface PullRequestClosedEvent {
  type: "change.merged" | "change.rejected";
  /** The change's own `project` field, as a merge in Stratum records it. */
  project: string;
  projectId?: string;
  payload: Record<string, unknown>;
}

/**
 * Close a change because its pull request closed on GitHub, and record the
 * matching event, in one D1 batch (SI-283): `merged` (with `githubPrState`
 * closed) when it merged, `rejected` otherwise.
 *
 * The event's insert runs first in the batch and carries the same condition
 * as the status update, so inside the transaction both see the same row: the
 * outbox row is written exactly when the status moves, and a failure leaves
 * neither. A replayed or late close changes nothing and records nothing. The
 * caller nudges the queue with the returned id; until then the sweep picks
 * the row up.
 */
export async function closeChangeForPullRequest(
  db: D1Database,
  logger: Logger,
  id: string,
  closed: { merged: boolean; mergedAt?: string },
  event: PullRequestClosedEvent,
): Promise<Result<{ transitioned: boolean; eventId: string }, AppError>> {
  const open = closed.merged
    ? "status NOT IN ('merged', 'reverted')"
    : "status NOT IN ('merged', 'rejected', 'reverted')";
  const eventId = newId("evt");
  try {
    const insert = db
      .prepare(
        `INSERT INTO events (id, type, project, project_id, actor_type, actor_id, payload, status, attempts, created_at)
         SELECT ?, ?, ?, ?, 'system', NULL, ?, 'pending', 0, ?
         WHERE EXISTS (SELECT 1 FROM changes WHERE id = ? AND ${open})`,
      )
      .bind(
        eventId,
        event.type,
        event.project,
        event.projectId ?? null,
        JSON.stringify(event.payload),
        new Date().toISOString(),
        id,
      );
    const update = closed.merged
      ? db
          .prepare(
            `UPDATE changes SET status = 'merged', merged_at = ?, github_pr_state = 'closed' WHERE id = ? AND ${open}`,
          )
          .bind(closed.mergedAt ?? new Date().toISOString(), id)
      : db
          .prepare(
            `UPDATE changes SET status = 'rejected', github_pr_state = 'closed' WHERE id = ? AND ${open}`,
          )
          .bind(id);
    const [, updated] = await db.batch([insert, update]);
    const transitioned = (updated?.meta?.changes ?? 0) > 0;
    logger.debug("Change closed by its pull request", {
      changeId: id,
      merged: closed.merged,
      transitioned,
    });
    return ok({ transitioned, eventId });
  } catch (error) {
    const appError = new AppError(
      error instanceof Error ? error.message : "Failed to close change for its pull request",
      "DATABASE_ERROR",
      500,
      { operation: "closeChangeForPullRequest", changeId: id },
    );
    logger.error("Failed to close change for its pull request", appError);
    return err(appError);
  }
}

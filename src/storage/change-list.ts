/**
 * Reads for the Changes list page (forge #21): one page of a project's changes
 * for a tab and its filters, the tab counts, and the facts each row shows
 * (author, gates, reviews, last activity). The page groups and labels what
 * these return; see src/ui/change-status.ts.
 *
 * Everything here is read-only and bounded: a page is at most `limit + 1`
 * rows, and the per-row facts are read in two queries over that page's ids.
 */
import type { Change, PromotionWaitReason } from "../types";
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";
import type { ChangeOverlap } from "./change-overlap";
import type { StoredPrReview } from "./pr-review-state";

export type ChangeListState = "open" | "merged" | "closed" | "all";

/** `@handle` (a person's username), every agent-authored change, or every person-authored one. */
export type ChangeAuthorFilter =
  | { kind: "user"; username: string }
  | { kind: "agents" }
  | { kind: "people" };

export interface ChangeListQuery {
  /** The project's UUID; legacy rows without one match on `projectName`. */
  projectId: string;
  projectName: string;
  state: ChangeListState;
  author?: ChangeAuthorFilter;
  /** Matched against the title and the workspace name. */
  q?: string;
  /** Only changes promoted to a pull request (SI-243). */
  withPullRequest?: boolean;
  limit: number;
  offset: number;
}

export interface ChangeListRow {
  id: string;
  workspace: string;
  title?: string;
  status: Change["status"];
  agentId?: string;
  agentName?: string;
  authorUsername?: string;
  evalPassed?: boolean;
  evalRequestedAt?: string;
  touchesProtectedConfig: boolean;
  /** The evaluated diff edits `.github/` (SI-301, migration 115). */
  touchesGitHubConfig?: boolean;
  createdAt: string;
  mergedAt?: string;
  promotedAt?: string;
  githubPrNumber?: number;
  githubPrUrl?: string;
  githubPrState?: string;
  githubPrDraft?: boolean;
  /**
   * Why the change waits on a person to promote it, when an agent was refused
   * promoting this evaluated revision (SI-54).
   */
  promotionWaitingReason?: PromotionWaitReason;
  /** The newest of the change's own timestamps, its evaluations and its reviews. */
  updatedAt: string;
}

export interface ChangeGates {
  passed: number;
  total: number;
  /** Evaluator types whose newest result failed, in the order they ran. */
  failing: string[];
}

export interface ChangeReviewSummary {
  approvals: number;
  /** Usernames (or ids, for a reviewer with no username) whose current verdict requests changes. */
  changesRequestedBy: string[];
}

export interface ChangeListFacts {
  gates: Map<string, ChangeGates>;
  reviews: Map<string, ChangeReviewSummary>;
  /** Other open changes that edit the same files (SI-59); read by the route. */
  overlaps?: Map<string, ChangeOverlap[]>;
  /** The latest GitHub review on each pull request (SI-243); read by the route. */
  prReviews?: Map<string, StoredPrReview>;
}

/*
 * The state buckets, as SQL over `changes` aliased `c`. They must match
 * `changeState` in src/ui/change-status.ts: a promoted change whose pull
 * request was merged or closed on GitHub is finished, not live.
 */
const mergedSql = (c: string) =>
  `(${c}.status = 'merged' OR (${c}.status = 'promoted' AND ${c}.github_pr_state = 'merged'))`;
const closedSql = (c: string) =>
  `(${c}.status IN ('rejected', 'reverted') OR (${c}.status = 'promoted' AND ${c}.github_pr_state = 'closed'))`;
/** The Open tab's rule, for `changes` aliased `alias`. */
export const openChangeSql = (alias: string) =>
  `(NOT ${mergedSql(alias)} AND NOT ${closedSql(alias)})`;
const MERGED_SQL = mergedSql("c");
const CLOSED_SQL = closedSql("c");
const OPEN_SQL = openChangeSql("c");

/** The order of the Open tab's groups; matches CHANGE_GROUP_ORDER. */
const GROUP_RANK_SQL = `CASE
  WHEN c.status IN ('accepted', 'approved', 'external') THEN 0
  WHEN c.status = 'evaluating' THEN 2
  WHEN c.status = 'promoted' THEN 3
  ELSE 1 END`;

/*
 * Last activity. SQLite's multi-argument MAX is NULL if any argument is, so
 * every optional timestamp falls back to created_at. The subqueries use the
 * change_id indexes on eval_runs and change_reviews.
 */
const UPDATED_SQL = `MAX(
  c.created_at,
  COALESCE(c.eval_requested_at, c.created_at),
  COALESCE(c.promoted_at, c.created_at),
  COALESCE(c.merged_at, c.created_at),
  COALESCE((SELECT MAX(e.ran_at) FROM eval_runs e WHERE e.change_id = c.id), c.created_at),
  COALESCE((SELECT MAX(r.created_at) FROM change_reviews r WHERE r.change_id = c.id), c.created_at)
)`;

interface Where {
  clause: string;
  binds: unknown[];
}

/** `LIKE` matches `%` and `_` literally only when they are escaped. */
function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

/** The project scope and the author and text filters, shared by the page and its counts. */
function filterWhere(query: Omit<ChangeListQuery, "state" | "limit" | "offset">): Where {
  const parts = ["(c.project_id = ? OR (c.project_id IS NULL AND c.project = ?))"];
  const binds: unknown[] = [query.projectId, query.projectName];
  if (query.author?.kind === "agents") parts.push("c.agent_id IS NOT NULL");
  if (query.author?.kind === "people") parts.push("c.agent_id IS NULL");
  if (query.author?.kind === "user") {
    parts.push("u.username = ?");
    binds.push(query.author.username);
  }
  if (query.withPullRequest === true) parts.push("c.github_pr_number IS NOT NULL");
  const q = query.q?.trim();
  if (q !== undefined && q !== "") {
    parts.push("(c.title LIKE ? ESCAPE '\\' OR c.workspace LIKE ? ESCAPE '\\')");
    binds.push(likePattern(q), likePattern(q));
  }
  return { clause: parts.join(" AND "), binds };
}

function stateSql(state: ChangeListState): string {
  switch (state) {
    case "open":
      return OPEN_SQL;
    case "merged":
      return MERGED_SQL;
    case "closed":
      return CLOSED_SQL;
    case "all":
      return "1 = 1";
  }
}

function orderSql(state: ChangeListState): string {
  switch (state) {
    case "open":
      // Within a group, newest opened first. Not `updated_at`: a review or a
      // comment bumps it, so approving a change moved its row (SI-86). Through
      // julianday(), because some writers store SQLite's "YYYY-MM-DD HH:MM:SS"
      // and others ISO 8601, and the two do not order correctly as text.
      return `${GROUP_RANK_SQL}, julianday(c.created_at) DESC, c.id`;
    case "merged":
      return "COALESCE(c.merged_at, updated_at) DESC, c.id";
    default:
      return "updated_at DESC, c.id";
  }
}

interface ListRow {
  id: string;
  workspace: string;
  title: string | null;
  status: string;
  agent_id: string | null;
  agent_name: string | null;
  author_username: string | null;
  eval_passed: number | null;
  eval_requested_at: string | null;
  touches_protected_config: number | null;
  touches_github_config: number | null;
  created_at: string;
  merged_at: string | null;
  promoted_at: string | null;
  github_pr_number: number | null;
  github_pr_url: string | null;
  github_pr_state: string | null;
  github_pr_draft: number | null;
  /** Set only when the record is for the evaluated revision (see the query). */
  promotion_waiting_reason: string | null;
  updated_at: string;
}

function toRow(row: ListRow): ChangeListRow {
  const out: ChangeListRow = {
    id: row.id,
    workspace: row.workspace,
    status: row.status as Change["status"],
    touchesProtectedConfig: row.touches_protected_config === 1,
    touchesGitHubConfig: row.touches_github_config === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (typeof row.title === "string" && row.title !== "") out.title = row.title;
  if (row.agent_id !== null) out.agentId = row.agent_id;
  if (row.agent_name !== null) out.agentName = row.agent_name;
  if (row.author_username !== null) out.authorUsername = row.author_username;
  if (row.eval_passed !== null) out.evalPassed = row.eval_passed === 1;
  if (row.eval_requested_at !== null) out.evalRequestedAt = row.eval_requested_at;
  if (row.merged_at !== null) out.mergedAt = row.merged_at;
  if (row.promoted_at !== null) out.promotedAt = row.promoted_at;
  if (row.github_pr_number !== null) out.githubPrNumber = row.github_pr_number;
  if (row.github_pr_url !== null) out.githubPrUrl = row.github_pr_url;
  if (row.github_pr_state !== null) out.githubPrState = row.github_pr_state;
  if (row.github_pr_draft !== null) out.githubPrDraft = row.github_pr_draft === 1;
  if (
    row.promotion_waiting_reason === "github_workflows" ||
    row.promotion_waiting_reason === "protected_config"
  ) {
    out.promotionWaitingReason = row.promotion_waiting_reason;
  }
  return out;
}

const FROM_SQL = `FROM changes c
  LEFT JOIN users u ON u.id = c.created_by_user_id
  LEFT JOIN agents a ON a.id = c.agent_id`;

function dbError(error: unknown, operation: string): AppError {
  return error instanceof AppError
    ? error
    : new AppError(
        error instanceof Error ? error.message : "Failed to read changes",
        "DATABASE_ERROR",
        500,
        { operation },
      );
}

/**
 * One page of changes for a tab. Asks for `limit + 1` rows so the caller can
 * tell whether an older page exists without a second count.
 */
export async function listChangePage(
  db: D1Database,
  logger: Logger,
  query: ChangeListQuery,
): Promise<Result<{ rows: ChangeListRow[]; hasMore: boolean }, AppError>> {
  const where = filterWhere(query);
  try {
    const result = await db
      .prepare(
        `SELECT c.id, c.workspace, c.title, c.status, c.agent_id, a.name AS agent_name,
                u.username AS author_username, c.eval_passed, c.eval_requested_at,
                c.touches_protected_config, c.touches_github_config, c.created_at,
                c.merged_at, c.promoted_at,
                c.github_pr_number, c.github_pr_url, c.github_pr_state, c.github_pr_draft,
                CASE WHEN c.status = 'accepted' AND c.promotion_waiting_sha = c.evaluated_sha
                  THEN c.promotion_waiting_reason END AS promotion_waiting_reason,
                ${UPDATED_SQL} AS updated_at
         ${FROM_SQL}
         WHERE ${where.clause} AND ${stateSql(query.state)}
         ORDER BY ${orderSql(query.state)}
         LIMIT ? OFFSET ?`,
      )
      .bind(...where.binds, query.limit + 1, query.offset)
      .all<ListRow>();
    const rows = result.results.map(toRow);
    const hasMore = rows.length > query.limit;
    return ok({ rows: hasMore ? rows.slice(0, query.limit) : rows, hasMore });
  } catch (error) {
    const appError = dbError(error, "listChangePage");
    logger.error("Failed to list a page of changes", appError, { state: query.state });
    return err(appError);
  }
}

/** How many changes each tab holds under the current author and text filters. */
export async function countChangesByState(
  db: D1Database,
  logger: Logger,
  query: Omit<ChangeListQuery, "state" | "limit" | "offset">,
): Promise<Result<Record<ChangeListState, number>, AppError>> {
  const where = filterWhere(query);
  try {
    const row = await db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN ${OPEN_SQL} THEN 1 ELSE 0 END), 0) AS open,
           COALESCE(SUM(CASE WHEN ${MERGED_SQL} THEN 1 ELSE 0 END), 0) AS merged,
           COALESCE(SUM(CASE WHEN ${CLOSED_SQL} THEN 1 ELSE 0 END), 0) AS closed,
           COUNT(*) AS total
         ${FROM_SQL}
         WHERE ${where.clause}`,
      )
      .bind(...where.binds)
      .first<{ open: number; merged: number; closed: number; total: number }>();
    return ok({
      open: Number(row?.open ?? 0),
      merged: Number(row?.merged ?? 0),
      closed: Number(row?.closed ?? 0),
      all: Number(row?.total ?? 0),
    });
  } catch (error) {
    const appError = dbError(error, "countChangesByState");
    logger.error("Failed to count changes by state", appError);
    return err(appError);
  }
}

/** The people who have opened changes in the project, for the author filter. At most 20. */
export async function listChangeAuthors(
  db: D1Database,
  logger: Logger,
  scope: { projectId: string; projectName: string },
): Promise<string[]> {
  try {
    const result = await db
      .prepare(
        `SELECT u.username AS username, MAX(c.created_at) AS latest
         FROM changes c JOIN users u ON u.id = c.created_by_user_id
         WHERE (c.project_id = ? OR (c.project_id IS NULL AND c.project = ?))
           AND u.username IS NOT NULL
         GROUP BY u.username
         ORDER BY latest DESC
         LIMIT 20`,
      )
      .bind(scope.projectId, scope.projectName)
      .all<{ username: string }>();
    return result.results.map((row) => row.username);
  } catch (error) {
    // The filter still works by typing ?author=@handle; the menu just lists fewer names.
    logger.warn("Failed to list change authors", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

interface EvalRow {
  change_id: string;
  evaluator_type: string;
  passed: number | null;
  ran_at: string;
  round_id: string | null;
}

/**
 * Gates per change the way the merge gate reads them (src/merge/protection.ts):
 * for each evaluator type, its newest round, and within that round every run
 * of the type must have passed.
 */
export function summarizeGates(runs: ReadonlyArray<EvalRow>): Map<string, ChangeGates> {
  const byChange = new Map<string, EvalRow[]>();
  for (const run of runs) {
    byChange.set(run.change_id, [...(byChange.get(run.change_id) ?? []), run]);
  }
  const out = new Map<string, ChangeGates>();
  for (const [changeId, changeRuns] of byChange) {
    const key = (run: EvalRow) => run.round_id ?? run.ran_at;
    const newestRound = new Map<string, string>();
    for (const run of changeRuns) {
      const current = newestRound.get(run.evaluator_type);
      if (current === undefined || key(run) > current)
        newestRound.set(run.evaluator_type, key(run));
    }
    const verdicts = new Map<string, boolean>();
    for (const run of changeRuns) {
      if (key(run) !== newestRound.get(run.evaluator_type)) continue;
      verdicts.set(
        run.evaluator_type,
        (verdicts.get(run.evaluator_type) ?? true) && run.passed === 1,
      );
    }
    let passed = 0;
    const failing: string[] = [];
    for (const [type, ok] of verdicts) {
      if (ok) passed++;
      else failing.push(type);
    }
    out.set(changeId, { passed, total: verdicts.size, failing });
  }
  return out;
}

/** Gates and reviews for the changes on one page, in two queries. */
export async function loadChangeListFacts(
  db: D1Database,
  logger: Logger,
  changeIds: string[],
): Promise<ChangeListFacts> {
  const facts: ChangeListFacts = { gates: new Map(), reviews: new Map() };
  if (changeIds.length === 0) return facts;
  const placeholders = changeIds.map(() => "?").join(", ");
  try {
    const [runs, reviews] = await Promise.all([
      db
        .prepare(
          `SELECT change_id, evaluator_type, passed, ran_at, round_id
           FROM eval_runs WHERE change_id IN (${placeholders})
           ORDER BY ran_at, id`,
        )
        .bind(...changeIds)
        .all<EvalRow>(),
      db
        .prepare(
          `SELECT r.change_id, r.verdict, r.reviewer_id, u.username
           FROM change_reviews r LEFT JOIN users u ON u.id = r.reviewer_id
           WHERE r.change_id IN (${placeholders})
           ORDER BY r.created_at`,
        )
        .bind(...changeIds)
        .all<{
          change_id: string;
          verdict: string;
          reviewer_id: string;
          username: string | null;
        }>(),
    ]);
    facts.gates = summarizeGates(runs.results);
    for (const review of reviews.results) {
      const summary = facts.reviews.get(review.change_id) ?? {
        approvals: 0,
        changesRequestedBy: [],
      };
      if (review.verdict === "approve") summary.approvals++;
      if (review.verdict === "request_changes") {
        summary.changesRequestedBy.push(review.username ?? review.reviewer_id);
      }
      facts.reviews.set(review.change_id, summary);
    }
  } catch (error) {
    // The list is still useful without gate and review columns; say so in the log.
    logger.warn("Failed to load gates and reviews for the changes list", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return facts;
}

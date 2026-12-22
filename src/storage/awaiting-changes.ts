/**
 * The changes in a set of projects that only a person can move (SI-299): an
 * accepted change that edits GitHub workflows or the project's
 * merge-protection config, which an agent's promotion is refused for (see
 * `promotionNeedsPerson` in routes/changes.ts). Both edits are recorded when
 * the change is evaluated, so such a change is listed as soon as it is
 * accepted, before any agent tries to promote it (SI-302). The caller decides which
 * projects to ask about; this reads nothing outside them. A project in forge
 * mode (an enabled push mirror) merges in Stratum and promotes nothing, so its
 * changes are left out here, before the row cap, not after it.
 *
 * One indexed query per {@link MAX_D1_BINDS} projects (on
 * `idx_changes_project_id`), however many changes each project holds.
 */
import type { PromotionWaitReason } from "../types";
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";
import { MAX_D1_BINDS } from "./issue-labels";

/** The most rows one read returns; the page says so when there are more. */
export const AWAITING_LIMIT = 200;

export interface AwaitingChangeRow {
  id: string;
  projectId: string;
  title?: string;
  workspace: string;
  reason: PromotionWaitReason;
  /** ISO 8601: when an agent was first refused this revision, else when it was last evaluated. */
  waitingSince: string;
}

interface Row {
  id: string;
  project_id: string;
  title: string | null;
  workspace: string;
  waiting_reason: string | null;
  touches_protected_config: number | null;
  touches_github_config: number | null;
  waiting_since: string | null;
}

/*
 * Who only a person can promote: accepted, and either an agent was refused
 * promoting this evaluated revision, or the evaluated diff edits the
 * merge-protection config or `.github/`. A refusal recorded for an older
 * revision says nothing about this one. Both edit flags are written with the
 * evaluated revision, so a re-evaluation without the edit clears them; a row
 * evaluated before `touches_github_config` existed holds NULL there, which
 * matches nothing, so it shows only after a refusal, as it did before.
 */
const WAITING_REASON_SQL = `CASE WHEN c.promotion_waiting_sha = c.evaluated_sha
  THEN c.promotion_waiting_reason END`;

/*
 * How long it has waited: from the first refusal of this revision when there
 * was one, else from its newest evaluation (when it became accepted). Through
 * strftime so the two stored formats ("YYYY-MM-DD HH:MM:SS" and ISO 8601)
 * come out as one.
 */
const WAITING_SINCE_SQL = `strftime('%Y-%m-%dT%H:%M:%SZ', COALESCE(
  CASE WHEN c.promotion_waiting_sha = c.evaluated_sha THEN c.promotion_waiting_since END,
  (SELECT MAX(e.ran_at) FROM eval_runs e WHERE e.change_id = c.id),
  c.eval_requested_at,
  c.created_at
))`;

function toRow(row: Row): AwaitingChangeRow | null {
  const reason: PromotionWaitReason | null =
    row.waiting_reason === "github_workflows" || row.waiting_reason === "protected_config"
      ? row.waiting_reason
      : row.touches_protected_config === 1
        ? "protected_config"
        : row.touches_github_config === 1
          ? "github_workflows"
          : null;
  if (reason === null || row.waiting_since === null) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    ...(row.title !== null && row.title.trim() !== "" ? { title: row.title } : {}),
    workspace: row.workspace,
    reason,
    waitingSince: row.waiting_since,
  };
}

/**
 * The accepted changes in `projectIds` that wait on a person to promote them,
 * longest waiting first, at most {@link AWAITING_LIMIT}. `hasMore` is true when
 * there were more than that.
 */
export async function listAwaitingChanges(
  db: D1Database,
  logger: Logger,
  projectIds: readonly string[],
): Promise<Result<{ rows: AwaitingChangeRow[]; hasMore: boolean }, AppError>> {
  const ids = [...new Set(projectIds)];
  const rows: AwaitingChangeRow[] = [];
  try {
    for (let i = 0; i < ids.length; i += MAX_D1_BINDS) {
      const chunk = ids.slice(i, i + MAX_D1_BINDS);
      const result = await db
        .prepare(
          `SELECT c.id, c.project_id, c.title, c.workspace, c.touches_protected_config,
                  c.touches_github_config,
                  ${WAITING_REASON_SQL} AS waiting_reason,
                  ${WAITING_SINCE_SQL} AS waiting_since
           FROM changes c
           WHERE c.project_id IN (${chunk.map(() => "?").join(", ")})
             AND c.status = 'accepted'
             AND (c.touches_protected_config = 1 OR c.touches_github_config = 1
                  OR ${WAITING_REASON_SQL} IS NOT NULL)
             AND NOT EXISTS (
               SELECT 1 FROM push_mirrors m WHERE m.project_id = c.project_id AND m.enabled = 1
             )
           ORDER BY waiting_since, c.id
           LIMIT ?`,
        )
        .bind(...chunk, AWAITING_LIMIT + 1)
        .all<Row>();
      for (const row of result.results ?? []) {
        const view = toRow(row);
        if (view !== null) rows.push(view);
      }
    }
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to read changes",
            "DATABASE_ERROR",
            500,
            { operation: "listAwaitingChanges" },
          );
    logger.error("Failed to list changes waiting on a person", appError);
    return err(appError);
  }
  rows.sort((a, b) =>
    a.waitingSince === b.waitingSince
      ? a.id.localeCompare(b.id)
      : a.waitingSince < b.waitingSince
        ? -1
        : 1,
  );
  return ok({ rows: rows.slice(0, AWAITING_LIMIT), hasMore: rows.length > AWAITING_LIMIT });
}

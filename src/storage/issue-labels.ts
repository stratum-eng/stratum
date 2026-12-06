import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";

/**
 * Free-form label strings per issue (migration 036). Deliberately a flat
 * (issue_id, label) table instead of a label catalog + join: at this scale the
 * only operations are set/remove/list/filter, and a catalog (colors,
 * descriptions) can layer on later without rewriting these rows.
 */

/**
 * Normalise a thrown value into an `AppError`, preserving one that is already
 * an AppError and tagging anything else as DATABASE_ERROR with the operation
 * and context attached for the log line.
 *
 * @returns The existing `AppError`, or a new database error carrying the operation and context
 */
function toAppError(error: unknown, operation: string, context: Record<string, unknown>) {
  return error instanceof AppError
    ? error
    : new AppError(
        error instanceof Error ? error.message : `Failed in ${operation}`,
        "DATABASE_ERROR",
        500,
        { operation, ...context },
      );
}

/**
 * Replace an issue's label set. The full set is written each time (a delete +
 * inserts in one atomic batch), which keeps "add" and "remove" a single
 * operation and makes the endpoint idempotent.
 *
 * @returns The deduplicated labels stored for the issue, or an application error on failure
 */
export async function setIssueLabels(
  db: D1Database,
  logger: Logger,
  issueId: string,
  labels: string[],
): Promise<Result<string[], AppError>> {
  const createdAt = new Date().toISOString();
  // Dedupe exact strings; SQL would reject duplicates on the primary key.
  const unique = [...new Set(labels)];

  try {
    const statements = [
      db.prepare("DELETE FROM issue_labels WHERE issue_id = ?").bind(issueId),
      ...unique.map((label) =>
        db
          .prepare("INSERT INTO issue_labels (issue_id, label, created_at) VALUES (?, ?, ?)")
          .bind(issueId, label, createdAt),
      ),
    ];
    await db.batch(statements);
    logger.info("Issue labels set", { issueId, count: unique.length });
    return ok(unique);
  } catch (error) {
    const appError = toAppError(error, "setIssueLabels", { issueId });
    logger.error("Failed to set issue labels", appError, { issueId });
    return err(appError);
  }
}

/** What `editIssueLabels` did: the labels the issue ends up with, and any add that did not fit. */
export interface LabelEdit {
  /** The issue's labels after the edit, sorted. */
  labels: string[];
  /**
   * Labels asked for in `add` that are not on the issue afterwards, because the
   * issue was already at `cap`. Empty unless another writer filled the issue
   * between the caller's own cap check and this write.
   */
  notAdded: string[];
}

/**
 * Add and remove labels in one atomic batch, keeping every label not named
 * (SI-77). Unlike `setIssueLabels`, this never reads the set first and writes it
 * back, so two writers editing different labels on one issue cannot lose each
 * other's edit.
 *
 * Removes run before adds. Each insert is guarded by the issue's current label
 * count, inside the same batch, so the issue never holds more than `cap` labels
 * even when two writers race: an add that does not fit is left out and reported
 * in `notAdded`. Callers check the cap against the projected set first, so in
 * the uncontended case that list is empty.
 *
 * @returns The resulting labels (sorted) and the adds that did not fit, or an application error
 */
export async function editIssueLabels(
  db: D1Database,
  logger: Logger,
  issueId: string,
  edit: { add: string[]; remove: string[] },
  cap: number,
): Promise<Result<LabelEdit, AppError>> {
  const createdAt = new Date().toISOString();
  const add = [...new Set(edit.add)];
  const remove = [...new Set(edit.remove)];
  // The DELETE binds the issue id plus one parameter per removed label.
  if (remove.length + 1 > MAX_D1_BINDS) {
    return err(
      new AppError("Too many labels in one edit", "VALIDATION_ERROR", 400, {
        add: add.length,
        remove: remove.length,
      }),
    );
  }

  try {
    const statements: D1PreparedStatement[] = [];
    if (remove.length > 0) {
      statements.push(
        db
          .prepare(
            `DELETE FROM issue_labels WHERE issue_id = ? AND label IN (${remove.map(() => "?").join(", ")})`,
          )
          .bind(issueId, ...remove),
      );
    }
    for (const label of add) {
      statements.push(
        db
          .prepare(
            "INSERT OR IGNORE INTO issue_labels (issue_id, label, created_at) SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM issue_labels WHERE issue_id = ?) < ?",
          )
          .bind(issueId, label, createdAt, issueId, cap),
      );
    }
    // Read the result inside the same batch, so it is the set this edit produced.
    statements.push(
      db
        .prepare("SELECT label FROM issue_labels WHERE issue_id = ? ORDER BY label ASC")
        .bind(issueId),
    );
    const results = await db.batch<{ label: string }>(statements);
    const labels = (results[results.length - 1]?.results ?? []).map((row) => row.label);
    const present = new Set(labels);
    const notAdded = add.filter((label) => !present.has(label));
    logger.info("Issue labels edited", {
      issueId,
      added: add.length - notAdded.length,
      removed: remove.length,
      notAdded: notAdded.length,
    });
    return ok({ labels, notAdded });
  } catch (error) {
    const appError = toAppError(error, "editIssueLabels", { issueId });
    logger.error("Failed to edit issue labels", appError, { issueId });
    return err(appError);
  }
}

/** Labels for one issue, sorted for stable display. */
export async function listIssueLabels(
  db: D1Database,
  logger: Logger,
  issueId: string,
): Promise<Result<string[], AppError>> {
  try {
    const result = await db
      .prepare("SELECT label FROM issue_labels WHERE issue_id = ? ORDER BY label ASC")
      .bind(issueId)
      .all<{ label: string }>();
    return ok(result.results.map((r) => r.label));
  } catch (error) {
    const appError = toAppError(error, "listIssueLabels", { issueId });
    logger.error("Failed to list issue labels", appError, { issueId });
    return err(appError);
  }
}

/**
 * D1 caps how many parameters a single query may bind; `getLabelsForIssues`
 * chunks its `IN (...)` list to stay under it. `src/storage/d1-backup.ts`
 * carries the same value for its batched restore inserts.
 */
export const MAX_D1_BINDS = 100;

/**
 * Labels for many issues, chunked to respect D1's bind ceiling — D1 allows at
 * most MAX_D1_BINDS bound parameters per statement, and both the API (up to 500
 * ids) and the issues page can exceed that in one call. Exceeding it raises
 * `SQLITE_ERROR: too many SQL variables`, which surfaced as a 500 from the API
 * and as silently label-less issues in the UI.
 *
 * @param issueIds - The issue identifiers whose labels should be retrieved
 * @returns A map of issue id to sorted labels; issues without labels are absent, not empty arrays
 */
export async function getLabelsForIssues(
  db: D1Database,
  logger: Logger,
  issueIds: string[],
): Promise<Result<Record<string, string[]>, AppError>> {
  if (issueIds.length === 0) return ok({});
  try {
    const byIssue: Record<string, string[]> = {};
    // One `?` is bound per issue id, and D1 caps bound parameters per query, so a
    // single IN (...) over a whole page would fail outright once the page grows
    // past that ceiling. Chunk the ids and merge. (`src/storage/d1-backup.ts`
    // encodes the same platform limit for its batched inserts.)
    for (let i = 0; i < issueIds.length; i += MAX_D1_BINDS) {
      const chunk = issueIds.slice(i, i + MAX_D1_BINDS);
      const placeholders = chunk.map(() => "?").join(", ");
      const result = await db
        .prepare(
          `SELECT issue_id, label FROM issue_labels WHERE issue_id IN (${placeholders}) ORDER BY label ASC`,
        )
        .bind(...chunk)
        .all<{ issue_id: string; label: string }>();
      for (const row of result.results) {
        const labels = byIssue[row.issue_id] ?? [];
        labels.push(row.label);
        byIssue[row.issue_id] = labels;
      }
    }
    return ok(byIssue);
  } catch (error) {
    const appError = toAppError(error, "getLabelsForIssues", { count: issueIds.length });
    logger.error("Failed to load labels for issues", appError, {});
    return err(appError);
  }
}

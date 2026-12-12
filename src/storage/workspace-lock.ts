/**
 * Reads whether a workspace is locked (SI-142) from its changes. Kept apart
 * from storage/changes.ts so the many tests that replace that module whole
 * do not have to learn this function; the project clause matches its
 * IN_PROJECT (a change row is the project's by `project_id`, or, before that
 * was backfilled, by either form of `project`).
 */
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";
import type { ChangeProjectScope } from "./changes";

/**
 * The change that locks a workspace, if one does (SI-142). A workspace is
 * locked once its work was turned down: it has no open change, and its newest
 * settled change was rejected (by a maintainer, or by closing its pull
 * request). Pushes, commits, updates and new changes are then refused; reads
 * still work for writers. Work picks up again in a new workspace.
 *
 * One query: an open change sorts first and answers "not locked"; otherwise
 * the newest settled change decides. An external pull request that was never
 * imported is not a change on the workspace and is left out.
 */
export async function getWorkspaceLock(
  db: D1Database,
  logger: Logger,
  scope: ChangeProjectScope,
  workspace: string,
): Promise<Result<{ rejectedChangeId: string } | null, AppError>> {
  try {
    const row = await db
      .prepare(
        `SELECT id, status FROM changes WHERE workspace = ? AND status != 'external' AND (project_id = ? OR (project_id IS NULL AND project IN (?, ?))) ORDER BY (status NOT IN ('merged', 'rejected', 'reverted')) DESC, created_at DESC LIMIT 1`,
      )
      .bind(workspace, scope.id, scope.id, scope.displayName)
      .first<{ id: string; status: string }>();
    if (!row || row.status !== "rejected") return ok(null);
    return ok({ rejectedChangeId: row.id });
  } catch (error) {
    const appError = new AppError(
      error instanceof Error ? error.message : "Failed to read a workspace's lock",
      "DATABASE_ERROR",
      500,
      { operation: "getWorkspaceLock", projectId: scope.id, workspace },
    );
    logger.error("Failed to read a workspace's lock", appError);
    return err(appError);
  }
}

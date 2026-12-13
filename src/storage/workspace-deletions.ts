/**
 * Workspaces being deleted (SI-147), kept in D1 so a delete and a change being
 * opened from the same workspace always see each other.
 *
 * A delete (the nightly sweep, or `DELETE .../workspaces/:name`) marks the
 * workspace, removes its KV entry, then looks for open changes. A new change
 * writes its row, then asks whether the workspace is marked. D1 has a single
 * primary, so whichever check runs second sees the other's write: the delete
 * finds the change and keeps the workspace, or the change finds the mark and
 * is closed before anything is dispatched for it. The KV entry cannot carry
 * this alone, because a KV delete can take up to a minute to reach other
 * locations, where a re-read still finds the entry.
 */

/** How long a mark counts. A delete finishes in seconds; this leaves room. */
export const WORKSPACE_DELETION_WINDOW_MS = 15 * 60 * 1000;
/**
 * The sweep purges marks older than this. Two days, so a mark written just
 * after one nightly sweep is still there for the next, which uses it to find
 * changes a delete left open (SI-155).
 */
export const WORKSPACE_DELETION_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * Mark a workspace as being deleted, and answer the attempt's id for
 * `clearWorkspaceDeleting`. `workspaceKey` is its KV key and `createdAt` the
 * entry's own, so a later workspace with the same name is not caught by this
 * mark. Each attempt writes its own row, so two deletes of one workspace
 * running at once each keep their mark until they are done. Throws on a failed
 * write: the caller then keeps the workspace.
 */
export async function markWorkspaceDeleting(
  db: D1Database,
  workspaceKey: string,
  createdAt: string,
  now: Date = new Date(),
): Promise<string> {
  const attemptId = `wsdel_${crypto.randomUUID().replaceAll("-", "")}`;
  await db
    .prepare(
      `INSERT INTO workspace_deletions (attempt_id, workspace_key, workspace_created_at, started_at)
       VALUES (?, ?, ?, ?)`,
    )
    .bind(attemptId, workspaceKey, createdAt || "", now.toISOString())
    .run();
  return attemptId;
}

/**
 * Remove the mark of a delete attempt that kept the workspace; another
 * attempt's mark stays. Best effort: a mark left behind lapses on its own.
 */
export async function clearWorkspaceDeleting(db: D1Database, attemptId: string): Promise<void> {
  await db
    .prepare("DELETE FROM workspace_deletions WHERE attempt_id = ?")
    .bind(attemptId)
    .run()
    .catch(() => undefined);
}

/** Whether a delete of this workspace started within the last 15 minutes. Throws on a failed read. */
export async function isWorkspaceDeleting(
  db: D1Database,
  workspaceKey: string,
  createdAt: string,
  now: Date = new Date(),
): Promise<boolean> {
  const since = new Date(now.getTime() - WORKSPACE_DELETION_WINDOW_MS).toISOString();
  const row = await db
    .prepare(
      `SELECT 1 AS marked FROM workspace_deletions
        WHERE workspace_key = ? AND workspace_created_at = ? AND started_at >= ?`,
    )
    .bind(workspaceKey, createdAt || "", since)
    .first<{ marked: number }>();
  return row !== null;
}

/** Delete marks older than two days. Returns how many went. */
export async function purgeOldWorkspaceDeletions(
  db: D1Database,
  now: Date = new Date(),
): Promise<number> {
  const before = new Date(now.getTime() - WORKSPACE_DELETION_RETENTION_MS).toISOString();
  const result = await db
    .prepare("DELETE FROM workspace_deletions WHERE started_at < ?")
    .bind(before)
    .run();
  return result.meta?.changes ?? 0;
}

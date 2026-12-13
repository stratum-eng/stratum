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
/** The sweep purges marks older than this. */
export const WORKSPACE_DELETION_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * Mark a workspace as being deleted. `workspaceKey` is its KV key and
 * `createdAt` the entry's own, so a later workspace with the same name is not
 * caught by this mark. Throws on a failed write: the caller then keeps the
 * workspace.
 */
export async function markWorkspaceDeleting(
  db: D1Database,
  workspaceKey: string,
  createdAt: string,
  now: Date = new Date(),
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO workspace_deletions (workspace_key, workspace_created_at, started_at)
       VALUES (?, ?, ?)
       ON CONFLICT (workspace_key, workspace_created_at) DO UPDATE SET started_at = excluded.started_at`,
    )
    .bind(workspaceKey, createdAt || "", now.toISOString())
    .run();
}

/** Remove the mark of a delete that kept the workspace. Best effort: a mark left behind lapses on its own. */
export async function clearWorkspaceDeleting(
  db: D1Database,
  workspaceKey: string,
  createdAt: string,
): Promise<void> {
  await db
    .prepare("DELETE FROM workspace_deletions WHERE workspace_key = ? AND workspace_created_at = ?")
    .bind(workspaceKey, createdAt || "")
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

/** Delete marks older than a day. Returns how many went. */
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

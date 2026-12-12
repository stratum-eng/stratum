/**
 * Each project's repository size, as the nightly backup measured it (SI-68).
 *
 * Cloudflare Artifacts reports no repository size, so the backup's full clone
 * is the one place it is known. It is stored on the backup's own per-project
 * row (`backup_state`, migration 102) and read by project settings.
 */

/** A repository size and when it was measured. */
export interface RepoSize {
  bytes: number;
  measuredAt: string;
}

/**
 * Record a project's measured repository size. Leaves the row's backup cursor
 * as it is, so a size written before the cursor moves cannot reorder the
 * backup rotation.
 */
export async function recordRepoSize(
  db: D1Database,
  projectId: string,
  bytes: number,
  measuredAt: string,
): Promise<void> {
  if (!Number.isFinite(bytes) || bytes < 0) return;
  await db
    .prepare(
      "INSERT INTO backup_state (project_id, repo_bytes, repo_bytes_at) VALUES (?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET repo_bytes = excluded.repo_bytes, repo_bytes_at = excluded.repo_bytes_at",
    )
    .bind(projectId, Math.round(bytes), measuredAt)
    .run();
}

/** A project's last measured repository size, or null when none is recorded. */
export async function getRepoSize(db: D1Database, projectId: string): Promise<RepoSize | null> {
  const row = await db
    .prepare("SELECT repo_bytes, repo_bytes_at FROM backup_state WHERE project_id = ?")
    .bind(projectId)
    .first<{ repo_bytes: number | null; repo_bytes_at: string | null }>();
  if (!row || row.repo_bytes === null || row.repo_bytes_at === null) return null;
  return { bytes: row.repo_bytes, measuredAt: row.repo_bytes_at };
}

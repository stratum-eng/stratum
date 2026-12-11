/**
 * Which open changes edit the same files (SI-59).
 *
 * Agents working in parallel collide in shared files, and nobody finds out
 * until the second pull request conflicts with main. Every evaluation already
 * has the change's diff, so it records the paths that diff touches here, and
 * the change page, the Changes list and `stratum_get_change` read back the
 * other open changes in the same project whose recorded paths meet them.
 *
 * Best effort throughout: a failed write or read is logged and the caller
 * carries on without the overlap. Nothing here gates a merge.
 */
import type { Logger } from "../utils/logger";
import { openChangeSql } from "./change-list";

/** At most this many paths are kept per change; the rest of a larger diff is not compared. */
export const MAX_RECORDED_PATHS = 1000;
/** At most this many other changes are reported for one change. */
const MAX_OVERLAPPING_CHANGES = 20;
/** At most this many shared paths are listed per overlapping change. */
const MAX_SHARED_PATHS_LISTED = 10;
/** Upper bound on the (change, path) rows one overlap read returns. */
const MAX_OVERLAP_ROWS = 2000;
/** Rows per INSERT: three bound parameters each, under D1's 100 per statement. */
const ROWS_PER_INSERT = 30;

export interface ChangeOverlap {
  changeId: string;
  /** The other change's title, else its workspace name. */
  title: string;
  workspace: string;
  status: string;
  /** Shared paths, sorted, at most {@link MAX_SHARED_PATHS_LISTED}. */
  paths: string[];
  /** How many paths the two changes share in all. */
  sharedPathCount: number;
}

/**
 * Records `paths` as the files `changeId`'s evaluated diff touches, replacing
 * what an earlier evaluation recorded, in one batch so a reader never sees half
 * of each. Keeps at most {@link MAX_RECORDED_PATHS}, in sorted order.
 */
export async function recordChangedPaths(
  db: D1Database,
  logger: Logger,
  record: { changeId: string; projectId: string; paths: readonly string[] },
): Promise<void> {
  const kept = [...new Set(record.paths)].sort().slice(0, MAX_RECORDED_PATHS);
  try {
    const statements = [
      db.prepare("DELETE FROM change_paths WHERE change_id = ?").bind(record.changeId),
    ];
    for (let start = 0; start < kept.length; start += ROWS_PER_INSERT) {
      const chunk = kept.slice(start, start + ROWS_PER_INSERT);
      statements.push(
        db
          .prepare(
            `INSERT INTO change_paths (change_id, project_id, path) VALUES ${chunk
              .map(() => "(?, ?, ?)")
              .join(", ")}`,
          )
          .bind(...chunk.flatMap((path) => [record.changeId, record.projectId, path])),
      );
    }
    await db.batch(statements);
  } catch (error) {
    logger.warn("Could not record the files a change touches", {
      changeId: record.changeId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

interface OverlapRow {
  change_id: string;
  other_id: string;
  title: string | null;
  workspace: string;
  status: string;
  path: string;
}

/**
 * For each change in `changeIds` that is open, the other open changes in the
 * same project whose recorded paths share at least one file with it. A change
 * that is not open, or has no recorded paths, maps to nothing.
 */
export async function findOverlappingChanges(
  db: D1Database,
  logger: Logger,
  changeIds: readonly string[],
): Promise<Map<string, ChangeOverlap[]>> {
  const out = new Map<string, ChangeOverlap[]>();
  if (changeIds.length === 0) return out;
  const placeholders = changeIds.map(() => "?").join(", ");
  let rows: OverlapRow[];
  try {
    const result = await db
      .prepare(
        `SELECT DISTINCT mine.change_id AS change_id, other.change_id AS other_id,
                oc.title AS title, oc.workspace AS workspace, oc.status AS status,
                other.path AS path
         FROM change_paths mine
         JOIN changes mc ON mc.id = mine.change_id
         JOIN change_paths other
           ON other.project_id = mine.project_id
          AND other.path = mine.path
          AND other.change_id != mine.change_id
         JOIN changes oc ON oc.id = other.change_id
         WHERE mine.change_id IN (${placeholders})
           AND ${openChangeSql("mc")} AND ${openChangeSql("oc")}
         ORDER BY mine.change_id, oc.created_at, oc.id, other.path
         LIMIT ${MAX_OVERLAP_ROWS}`,
      )
      .bind(...changeIds)
      .all<OverlapRow>();
    rows = result.results;
  } catch (error) {
    logger.warn("Could not read which open changes edit the same files", {
      changes: changeIds.length,
      error: error instanceof Error ? error.message : String(error),
    });
    return out;
  }

  for (const row of rows) {
    const list = out.get(row.change_id) ?? [];
    let entry = list.find((overlap) => overlap.changeId === row.other_id);
    if (entry === undefined) {
      if (list.length >= MAX_OVERLAPPING_CHANGES) continue;
      entry = {
        changeId: row.other_id,
        title: row.title ?? row.workspace,
        workspace: row.workspace,
        status: row.status,
        paths: [],
        sharedPathCount: 0,
      };
      list.push(entry);
      out.set(row.change_id, list);
    }
    entry.sharedPathCount++;
    if (entry.paths.length < MAX_SHARED_PATHS_LISTED) entry.paths.push(row.path);
  }
  return out;
}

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
/** Rows per INSERT: three bound parameters each, under D1's 100 per statement. */
const ROWS_PER_INSERT = 30;
/** Change ids per overlap read: one bound parameter each, under D1's 100 per statement. */
const IDS_PER_READ = 50;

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
  shared: number;
}

/**
 * For each change in `changeIds` that is open, the other open changes in the
 * same project whose recorded paths share at least one file with it. A change
 * that is not open, or has no recorded paths, maps to nothing.
 *
 * The limits are applied per pair and per change in SQL, after counting, so a
 * large diff can neither cut another pair's count short nor push a later
 * overlapping change off the list: each change gets its oldest
 * {@link MAX_OVERLAPPING_CHANGES} overlaps, each with its exact count and its
 * first {@link MAX_SHARED_PATHS_LISTED} paths.
 */
export async function findOverlappingChanges(
  db: D1Database,
  logger: Logger,
  changeIds: readonly string[],
): Promise<Map<string, ChangeOverlap[]>> {
  const out = new Map<string, ChangeOverlap[]>();
  // Read in batches, so a long id list stays under D1's bound-parameter cap.
  // Each batch fails alone: a failed one leaves only its own ids out.
  for (let start = 0; start < changeIds.length; start += IDS_PER_READ) {
    await readOverlaps(db, logger, changeIds.slice(start, start + IDS_PER_READ), out);
  }
  return out;
}

/** One batch of {@link findOverlappingChanges}, added to `out`. */
async function readOverlaps(
  db: D1Database,
  logger: Logger,
  changeIds: readonly string[],
  out: Map<string, ChangeOverlap[]>,
): Promise<void> {
  const placeholders = changeIds.map(() => "?").join(", ");
  let rows: OverlapRow[];
  try {
    const result = await db
      .prepare(
        `SELECT change_id, other_id, title, workspace, status, path, shared
         FROM (
           SELECT p.change_id, p.other_id, oc.title, oc.workspace, oc.status, p.path, p.shared,
                  DENSE_RANK() OVER (
                    PARTITION BY p.change_id ORDER BY oc.created_at, oc.id
                  ) AS other_rank
           FROM (
             SELECT mine.change_id AS change_id, other.change_id AS other_id,
                    other.path AS path,
                    COUNT(*) OVER (PARTITION BY mine.change_id, other.change_id) AS shared,
                    ROW_NUMBER() OVER (
                      PARTITION BY mine.change_id, other.change_id ORDER BY other.path
                    ) AS path_rank
             FROM change_paths mine
             JOIN changes mc ON mc.id = mine.change_id
             JOIN change_paths other
               ON other.project_id = mine.project_id
              AND other.path = mine.path
              AND other.change_id != mine.change_id
             JOIN changes theirs ON theirs.id = other.change_id
             WHERE mine.change_id IN (${placeholders})
               AND ${openChangeSql("mc")} AND ${openChangeSql("theirs")}
           ) p
           JOIN changes oc ON oc.id = p.other_id
           WHERE p.path_rank <= ${MAX_SHARED_PATHS_LISTED}
         )
         WHERE other_rank <= ${MAX_OVERLAPPING_CHANGES}
         ORDER BY change_id, other_rank, path`,
      )
      .bind(...changeIds)
      .all<OverlapRow>();
    rows = result.results;
  } catch (error) {
    logger.warn("Could not read which open changes edit the same files", {
      changes: changeIds.length,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  for (const row of rows) {
    const list = out.get(row.change_id) ?? [];
    let entry = list.find((overlap) => overlap.changeId === row.other_id);
    if (entry === undefined) {
      entry = {
        changeId: row.other_id,
        title: row.title ?? row.workspace,
        workspace: row.workspace,
        status: row.status,
        paths: [],
        sharedPathCount: Number(row.shared),
      };
      list.push(entry);
      out.set(row.change_id, list);
    }
    entry.paths.push(row.path);
  }
}

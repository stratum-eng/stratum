/**
 * Queue wait per evaluation run (SI-122): when it was requested and when a
 * queue consumer picked it up. Read by the queue-wait check and the daily
 * evaluation health check; see `src/services/evaluation-queue-health.ts`.
 */
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";

export interface QueueWait {
  runId: string;
  changeId: string;
  requestedAt: string;
  startedAt: string;
  waitMs: number;
}

/**
 * Record a run's pickup. Best effort: a failed write is logged and returns
 * false, because a missing measurement must never fail an evaluation. A
 * redelivery of the same run keeps the first pickup.
 */
export async function recordQueueWait(
  db: D1Database,
  logger: Logger,
  wait: QueueWait,
): Promise<boolean> {
  try {
    await db
      .prepare(
        `INSERT OR IGNORE INTO evaluation_queue_waits
           (run_id, change_id, requested_at, started_at, wait_ms)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(
        wait.runId,
        wait.changeId,
        wait.requestedAt,
        wait.startedAt,
        Math.max(0, Math.round(wait.waitMs)),
      )
      .run();
    return true;
  } catch (error) {
    logger.warn("Could not record the evaluation run's queue wait", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export interface QueueWaitStats {
  runs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

/**
 * 1-based nearest-rank position of the `p`th percentile among `count` sorted
 * values (0 < p <= 100); 0 when there are none. Nearest-rank, not
 * interpolated, so a percentile is always a wait some run really had.
 */
export function nearestRank(count: number, p: number): number {
  if (count <= 0) return 0;
  return Math.min(count, Math.max(1, Math.ceil((p / 100) * count)));
}

/**
 * Count, p50, p95 and longest wait of every run picked up at or after `since`,
 * computed in D1 over the whole window: a count, then one indexed row per
 * percentile, so the answer stays exact and the read stays small however many
 * runs the window holds.
 */
export async function queueWaitStatsSince(
  db: D1Database,
  logger: Logger,
  since: Date,
): Promise<Result<QueueWaitStats, Error>> {
  const from = since.toISOString();
  try {
    const summary = await db
      .prepare(
        `SELECT COUNT(*) AS runs, COALESCE(MAX(wait_ms), 0) AS max_ms
           FROM evaluation_queue_waits WHERE started_at >= ?`,
      )
      .bind(from)
      .first<{ runs: number; max_ms: number }>();
    const runs = summary?.runs ?? 0;
    const at = async (p: number): Promise<number> => {
      const rank = nearestRank(runs, p);
      if (rank === 0) return 0;
      const row = await db
        .prepare(
          `SELECT wait_ms FROM evaluation_queue_waits WHERE started_at >= ?
            ORDER BY wait_ms LIMIT 1 OFFSET ?`,
        )
        .bind(from, rank - 1)
        .first<{ wait_ms: number }>();
      return row?.wait_ms ?? 0;
    };
    return ok({ runs, p50Ms: await at(50), p95Ms: await at(95), maxMs: summary?.max_ms ?? 0 });
  } catch (error) {
    const cause = error instanceof Error ? error : new Error(String(error));
    logger.error("Could not read evaluation queue waits", cause);
    return err(cause);
  }
}

/** Delete rows for runs picked up before `before`. Returns how many went. */
export async function purgeQueueWaitsBefore(
  db: D1Database,
  logger: Logger,
  before: Date,
): Promise<number> {
  try {
    const result = await db
      .prepare("DELETE FROM evaluation_queue_waits WHERE started_at < ?")
      .bind(before.toISOString())
      .run();
    return result.meta?.changes ?? 0;
  } catch (error) {
    logger.warn("Could not prune old evaluation queue waits", {
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}

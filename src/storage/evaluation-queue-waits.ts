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
  /**
   * Where the run started: picked up from the queue (the default), replaced by
   * the stuck-run sweep while it still waited, or run inline on the request.
   * Inline rows are kept out of every statistic.
   */
  source?: "queue" | "sweep" | "inline";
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
           (run_id, change_id, requested_at, started_at, wait_ms, source)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        wait.runId,
        wait.changeId,
        wait.requestedAt,
        wait.startedAt,
        Math.max(0, Math.round(wait.waitMs)),
        wait.source ?? "queue",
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
 * Count, p50, p95 and longest wait of every queued run picked up at or after
 * `since` (inline runs never waited and are left out),
 * computed in D1 over the whole window in one statement, so the count and the
 * percentiles come from the same snapshot even while consumers insert rows.
 *
 * Percentiles are nearest-rank, not interpolated, so each is a wait some run
 * really had: the value at position ceil(p/100 * n), clamped to 1..n, of the
 * waits in ascending order. `(p * n + 99) / 100` is that ceiling in integer
 * arithmetic, since SQLite's `ceil` is an optional extension.
 */
export async function queueWaitStatsSince(
  db: D1Database,
  logger: Logger,
  since: Date,
): Promise<Result<QueueWaitStats, Error>> {
  try {
    const row = await db
      .prepare(
        `WITH w AS (
           SELECT wait_ms,
                  ROW_NUMBER() OVER (ORDER BY wait_ms) AS rn,
                  COUNT(*) OVER () AS n
             FROM evaluation_queue_waits
            WHERE started_at >= ? AND source != 'inline'
         )
         SELECT COUNT(*) AS runs,
                COALESCE(MAX(wait_ms), 0) AS max_ms,
                COALESCE(MAX(CASE WHEN rn = MAX(1, MIN(n, (50 * n + 99) / 100)) THEN wait_ms END), 0) AS p50_ms,
                COALESCE(MAX(CASE WHEN rn = MAX(1, MIN(n, (95 * n + 99) / 100)) THEN wait_ms END), 0) AS p95_ms
           FROM w`,
      )
      .bind(since.toISOString())
      .first<{ runs: number; max_ms: number; p50_ms: number; p95_ms: number }>();
    return ok({
      runs: row?.runs ?? 0,
      p50Ms: row?.p50_ms ?? 0,
      p95Ms: row?.p95_ms ?? 0,
      maxMs: row?.max_ms ?? 0,
    });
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

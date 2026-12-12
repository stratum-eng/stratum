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

/** Most rows one read returns. Far above an hour's or a day's runs today. */
export const QUEUE_WAIT_ROWS_READ = 20_000;

/** Waits of runs picked up at or after `since`, in milliseconds, unordered. */
export async function listQueueWaitsSince(
  db: D1Database,
  logger: Logger,
  since: Date,
): Promise<Result<Array<{ startedAt: string; waitMs: number }>, Error>> {
  try {
    const rows = await db
      .prepare(
        `SELECT started_at, wait_ms FROM evaluation_queue_waits
          WHERE started_at >= ?
          ORDER BY started_at DESC
          LIMIT ${QUEUE_WAIT_ROWS_READ}`,
      )
      .bind(since.toISOString())
      .all<{ started_at: string; wait_ms: number }>();
    return ok(
      (rows.results ?? []).map((row) => ({ startedAt: row.started_at, waitMs: row.wait_ms })),
    );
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

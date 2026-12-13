/**
 * Retention for tables that only grew (SI-181): expired sessions, the event
 * outbox, webhook delivery logs, failed imports, import metrics and sync
 * history. Each keeps request and repository details (paths, error text, an
 * IP-free but per-project trail) that is only useful for a while.
 *
 * Every table is swept the same way: delete up to `RETENTION_BATCH` rows past
 * its cutoff, by rowid, so one run stays small however far behind it starts.
 * The daily housekeeping run catches up over a few days if it ever has to.
 *
 * Timestamps in these tables are written two ways: ISO 8601 by the code
 * (`2026-12-13T03:00:00.000Z`) and SQLite's `CURRENT_TIMESTAMP`
 * (`2026-12-13 03:00:00`). Both start with the date, so the cutoff is a bare
 * date (`2026-12-13`): a row goes once its whole day is past the retention,
 * whichever form it has, and the comparison is on the raw column so its index
 * still serves the scan. A row can outlive its window by up to a day.
 */
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";

/** The most rows one table loses in one run. */
export const RETENTION_BATCH = 5000;

const DAY_MS = 24 * 60 * 60 * 1000;

interface RetentionRule {
  table: string;
  /** The timestamp column the cutoff applies to. */
  column: string;
  /** How long a row is kept, counted from `column`. */
  keepDays: number;
  /** A further condition a row must meet to go, if any. */
  where?: string;
}

/**
 * What goes, and after how long. A session goes a day after it expires. An
 * event goes 90 days after it was raised once it is processed or failed
 * (pending ones are the outbox's work, never purged), which keeps a project's
 * activity feed three months deep. Delivery logs, failed imports, import
 * metrics and sync history are diagnostic and keep 30, 90, 90 and 90 days.
 */
export const RETENTION_RULES: readonly RetentionRule[] = [
  { table: "sessions", column: "expires_at", keepDays: 1 },
  {
    table: "events",
    column: "created_at",
    keepDays: 90,
    where: "status IN ('processed', 'failed')",
  },
  { table: "webhook_deliveries", column: "created_at", keepDays: 30 },
  { table: "failed_imports", column: "created_at", keepDays: 90 },
  { table: "import_metrics", column: "recorded_at", keepDays: 90 },
  { table: "sync_history", column: "started_at", keepDays: 90 },
];

/**
 * Delete rows past their retention, table by table. A table that fails is
 * logged and skipped, so one bad table does not stop the rest. Returns how
 * many rows each table lost.
 */
export async function purgeExpiredRows(
  db: D1Database,
  logger: Logger,
  now: Date = new Date(),
): Promise<Result<Record<string, number>, AppError>> {
  const purged: Record<string, number> = {};
  let failures = 0;
  for (const rule of RETENTION_RULES) {
    const cutoff = new Date(now.getTime() - rule.keepDays * DAY_MS).toISOString().slice(0, 10);
    const extra = rule.where ? ` AND ${rule.where}` : "";
    try {
      const result = await db
        .prepare(
          `DELETE FROM ${rule.table} WHERE rowid IN (
             SELECT rowid FROM ${rule.table}
             WHERE ${rule.column} < ?${extra}
             LIMIT ?
           )`,
        )
        .bind(cutoff, RETENTION_BATCH)
        .run();
      purged[rule.table] = result.meta?.changes ?? 0;
    } catch (error) {
      failures++;
      logger.error("Failed to purge expired rows", error instanceof Error ? error : undefined, {
        table: rule.table,
      });
    }
  }
  const total = Object.values(purged).reduce((sum, n) => sum + n, 0);
  if (total > 0) logger.info("Purged expired rows", purged);
  if (failures === RETENTION_RULES.length) {
    return err(new AppError("Failed to purge expired rows", "DATABASE_ERROR", 500));
  }
  return ok(purged);
}

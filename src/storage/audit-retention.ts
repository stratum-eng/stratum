/**
 * Audit log retention (SI-180). Off unless the operator sets
 * `AUDIT_LOG_RETENTION_DAYS`: with it unset, every audit row is kept, as
 * before. With it set to a whole number of days from 90 to 36,500, the daily
 * housekeeping run deletes up to `AUDIT_PURGE_BATCH` rows older than that.
 *
 * audit_log is append-only below the application (migrations 055, 069, 109).
 * The delete trigger lets a row go only while `audit_log_purge` holds a cutoff
 * later than the row AND the row is past a fixed 90-day floor. So the purge is
 * one D1 batch, which runs as a transaction: write the cutoff, delete, clear
 * the cutoff. Nothing else in the code writes that table, and nothing can
 * remove the last 90 days whatever cutoff it writes.
 *
 * The cutoff is a bare date (`2026-12-13`), as in SI-181's retention purge:
 * a row goes once its whole day is past the window, so it can outlive the
 * window by up to a day.
 */
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";

/** The shortest window accepted, matching the floor in migration 109's trigger. */
export const AUDIT_RETENTION_MIN_DAYS = 90;

/** The longest window accepted (100 years); anything longer keeps every row. */
export const AUDIT_RETENTION_MAX_DAYS = 36_500;

/** The most audit rows one run deletes. */
export const AUDIT_PURGE_BATCH = 5000;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The configured window in days, or null when retention is off. A value that
 * isn't a whole number, or is below the floor, turns it off with a warning
 * rather than guessing what was meant.
 */
export function auditRetentionDays(raw: string | undefined, logger: Logger): number | null {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "") return null;
  if (!/^\d+$/.test(value)) {
    logger.warn("AUDIT_LOG_RETENTION_DAYS is not a whole number of days; audit rows are kept", {
      value,
    });
    return null;
  }
  const days = Number(value);
  if (days > AUDIT_RETENTION_MAX_DAYS) {
    logger.warn("AUDIT_LOG_RETENTION_DAYS is above the maximum; audit rows are kept", {
      value,
      maximum: AUDIT_RETENTION_MAX_DAYS,
    });
    return null;
  }
  if (days < AUDIT_RETENTION_MIN_DAYS) {
    logger.warn("AUDIT_LOG_RETENTION_DAYS is below the minimum; audit rows are kept", {
      days,
      minimum: AUDIT_RETENTION_MIN_DAYS,
    });
    return null;
  }
  return days;
}

/**
 * Delete up to `AUDIT_PURGE_BATCH` audit rows older than `days`. Returns how
 * many went (0 when retention is off).
 */
export async function purgeExpiredAuditLog(
  db: D1Database,
  rawDays: string | undefined,
  logger: Logger,
  now: Date = new Date(),
): Promise<Result<{ deleted: number; days: number | null }, AppError>> {
  const days = auditRetentionDays(rawDays, logger);
  if (days === null) return ok({ deleted: 0, days: null });
  let cutoff = "";
  try {
    cutoff = new Date(now.getTime() - days * DAY_MS).toISOString().slice(0, 10);
    const results = await db.batch([
      db
        .prepare(
          "INSERT INTO audit_log_purge (id, purge_before) VALUES (1, ?) " +
            "ON CONFLICT(id) DO UPDATE SET purge_before = excluded.purge_before",
        )
        .bind(cutoff),
      db
        .prepare(
          `DELETE FROM audit_log WHERE rowid IN (
             SELECT rowid FROM audit_log WHERE created_at < ? LIMIT ?
           )`,
        )
        .bind(cutoff, AUDIT_PURGE_BATCH),
      db.prepare("UPDATE audit_log_purge SET purge_before = NULL WHERE id = 1"),
    ]);
    const deleted = results[1]?.meta?.changes ?? 0;
    if (deleted > 0) logger.info("Purged expired audit rows", { deleted, days, cutoff });
    return ok({ deleted, days });
  } catch (error) {
    logger.error("Failed to purge expired audit rows", error instanceof Error ? error : undefined, {
      days,
    });
    return err(new AppError("Failed to purge expired audit rows", "DATABASE_ERROR", 500));
  }
}

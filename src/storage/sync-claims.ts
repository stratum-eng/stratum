/**
 * A project's sync claim, kept in D1 so that taking, refreshing and releasing
 * it are each one conditional statement (SI-377).
 *
 * The claim is what makes a pushed commit and a manual sync stand aside while
 * a sync of the project runs. It used to be the `in_progress` state of the KV
 * sync status, where every step was a read and then a separate write: two
 * pushes could both find no claim, and an older sync releasing "its own" claim
 * could clear a newer sync's claim written between its read and its write.
 * Here the database decides, so neither can happen. The KV status record is
 * still written for display (see src/storage/sync.ts).
 */
import type { Logger } from "../utils/logger";
import { SYNC_IN_PROGRESS_TTL_MS } from "./sync";

/**
 * How taking a claim ended: `claimed` (this job holds it now), `held` (another
 * job holds a live claim) or `unknown` (D1 could not be asked).
 */
export type SyncClaimResult = "claimed" | "held" | "unknown";

/**
 * Take the project's sync claim for `jobId`, or refresh it if `jobId` already
 * holds it. Succeeds only while no other job holds a live claim; a claim older
 * than {@link SYNC_IN_PROGRESS_TTL_MS} is dead and is taken over, so a job that
 * never reports back cannot hold the project for good.
 *
 * @param db - D1 database
 * @param namespace - Project namespace
 * @param slug - Project slug
 * @param jobId - The import job the claim is for
 * @param logger - Logger
 * @param nowMs - The current time; a parameter so tests can move it
 * @returns `claimed`, `held`, or `unknown` when the statement failed
 */
export async function claimSync(
  db: D1Database,
  namespace: string,
  slug: string,
  jobId: string,
  logger: Logger,
  nowMs: number = Date.now(),
): Promise<SyncClaimResult> {
  try {
    const result = await db
      .prepare(
        `INSERT INTO sync_claims (namespace, slug, claimed_by, claimed_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(namespace, slug) DO UPDATE SET
           claimed_by = excluded.claimed_by, claimed_at_ms = excluded.claimed_at_ms
         WHERE sync_claims.claimed_by = excluded.claimed_by
            OR sync_claims.claimed_at_ms <= ?`,
      )
      .bind(namespace, slug, jobId, nowMs, nowMs - SYNC_IN_PROGRESS_TTL_MS)
      .run();
    return (result.meta?.changes ?? 0) === 1 ? "claimed" : "held";
  } catch (error) {
    logger.warn("Could not take the sync claim", {
      namespace,
      slug,
      jobId,
      error: error instanceof Error ? error.message : String(error),
    });
    return "unknown";
  }
}

/**
 * Release the project's sync claim if, and only if, `jobId` holds it. A claim
 * held by another job (a newer sync's) is left alone.
 *
 * Best effort: a failure is logged, and the claim lapses after
 * {@link SYNC_IN_PROGRESS_TTL_MS}.
 *
 * @returns True when this job's claim was released
 */
export async function releaseSyncClaim(
  db: D1Database,
  namespace: string,
  slug: string,
  jobId: string,
  logger: Logger,
): Promise<boolean> {
  try {
    const result = await db
      .prepare("DELETE FROM sync_claims WHERE namespace = ? AND slug = ? AND claimed_by = ?")
      .bind(namespace, slug, jobId)
      .run();
    return (result.meta?.changes ?? 0) === 1;
  } catch (error) {
    logger.warn("Could not release the sync claim; it will lapse", {
      namespace,
      slug,
      jobId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

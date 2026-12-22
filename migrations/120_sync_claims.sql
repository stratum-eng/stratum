-- Migration 120: a project's sync claim lives in D1, taken and given back with
-- single conditional statements (SI-377).
--
-- The claim that makes a pushed commit and a manual sync stand aside while a
-- sync runs was the `in_progress` state of the project's KV sync status. KV has
-- no conditional write, so every step on it was a read then a separate write:
-- two pushes could both find no claim and both queue a sync, and a cancelled
-- or dropped sync could check that the claim was its own, lose the race to a
-- newer sync's claim, and then clear it.
--
-- One row per project path: the import job holding the claim and when it took
-- it (epoch ms). A claim is taken only while no live claim of another job
-- exists, refreshed only by its own job, and released only by its own job. A
-- claim older than SYNC_IN_PROGRESS_TTL_MS (30 minutes) is treated as dead and
-- may be taken over, as the KV claim was. The KV status record is still written
-- for display. Deleted with the project.
--
-- Additive only. A KV claim written before this release is not consulted; a
-- sync running across the deploy may have a second one queued beside it, which
-- is idempotent.

CREATE TABLE IF NOT EXISTS sync_claims (
  namespace TEXT NOT NULL,
  slug TEXT NOT NULL,
  claimed_by TEXT NOT NULL,
  claimed_at_ms INTEGER NOT NULL,
  PRIMARY KEY (namespace, slug)
);

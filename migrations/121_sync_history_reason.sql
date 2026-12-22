-- Migration 121: a sync history row can say why an automatic sync ran
-- (SI-380).
--
-- The hourly check for a missed push starts a sync when GitHub's default
-- branch is ahead of the commit Stratum last synced, which means a push
-- webhook was lost. Those syncs are recorded with trigger 'auto' and reason
-- 'missed webhook', so a lost delivery shows in the project's sync history.
-- The trigger CHECK is left as it is: widening it would need a table rebuild.
--
-- The column holds only fixed strings written by Stratum, never text from a
-- request or from GitHub. NULL for every other sync, and for every row written
-- before this migration.
--
-- Additive only: no table rebuild and no change to existing rows. Code from
-- before this release ignores the column.

ALTER TABLE sync_history ADD COLUMN reason TEXT;

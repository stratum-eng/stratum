-- When the change last got a request for changes, from a Stratum reviewer or a
-- GitHub changes-requested review (SI-112).
--
-- An inline re-evaluation keeps the change in its status while it runs, so a
-- passing verdict must tell a request made during its run, which holds the pass
-- back, from one made before it started, which the run was asked to settle.
-- `changes_requested_during_eval` cannot: it is one flag shared by every run,
-- so two overlapping inline runs could lose a GitHub review made between their
-- starts. The time can: the verdict compares it with its own run's start.
--
-- Nullable: NULL means no request was recorded since this column existed.
ALTER TABLE changes ADD COLUMN changes_requested_at TEXT;

-- A change already flagged has a request of unknown time. Stamping it with the
-- migration's time holds back an inline run that was in flight across the
-- upgrade, as the flag did, and no run that starts afterwards. Same format as
-- the app's `toISOString()`, so the two compare as strings.
UPDATE changes
  SET changes_requested_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE changes_requested_during_eval = 1;

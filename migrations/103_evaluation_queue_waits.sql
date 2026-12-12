-- How long each evaluation run waited on the queue before a consumer picked it
-- up (SI-122), so queue capacity can be judged and alerted on from data.
--
-- One row per run, written when the run starts. A redelivered message for the
-- same run keeps the first pickup (INSERT OR IGNORE on the primary key), so a
-- retry never inflates the wait.
--
-- run_id: the run (`changes.eval_run_id` at the time it was requested).
-- change_id: the change it evaluated.
-- requested_at: when the run was requested (`changes.eval_requested_at`).
-- started_at: when a consumer picked it up, as an ISO 8601 timestamp. For a
--   run the stuck-run sweep replaced before any consumer picked it up, when
--   the sweep found it still waiting: its wait is then a lower bound.
-- wait_ms: started_at minus requested_at, in milliseconds, never negative.
-- source: 'queue' for a run a queue consumer picked up, 'sweep' for one the
--   stuck-run sweep replaced while it still waited, 'inline' for one run on
--   the request because no queue was bound or the send failed. Inline rows
--   never waited and are left out of every statistic; they exist so the
--   sweep does not mistake a stuck inline run for one still on the queue.
--
-- Rows older than 14 days are deleted by the daily evaluation health check.
CREATE TABLE IF NOT EXISTS evaluation_queue_waits (
  run_id TEXT PRIMARY KEY,
  change_id TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  started_at TEXT NOT NULL,
  wait_ms INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT 'queue'
);

CREATE INDEX IF NOT EXISTS idx_evaluation_queue_waits_started_at
  ON evaluation_queue_waits (started_at);

-- The agent reviewer's runs (SI-105): one row per evaluated revision of a
-- promoted change it was asked to review, from dispatch to the executor's
-- report. Advisory: nothing gates on this table.
--
-- UNIQUE (change_id, evaluated_sha) is what makes a revision reviewed at most
-- once, however many times its verdict is reported to the pull request.
--
-- status: pending (recorded, not yet handed to the executor; a retried
-- request picks it up again), dispatched (waiting for the executor), passed
-- (the reviewer answered, findings or none), failed (it ran and gave no
-- usable answer), errored (it could not run), refused (a budget or a setting
-- stopped it before dispatch). Token counts and cost_usd come from the
-- executor's gateway meter, never from the container. report_token is set by
-- the report that finished the review: its spend is written in the same D1
-- batch only where the token matches, so a replayed report spends nothing.
-- claim_token and claimed_at are set by the delivery working on a pending
-- review: another delivery may take it only once it is released (after a
-- failure) or the claim is older than its lease, so only one dispatches it.
CREATE TABLE IF NOT EXISTS agent_reviews (
  id TEXT PRIMARY KEY,
  change_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  evaluated_sha TEXT NOT NULL,
  pr_head_sha TEXT,
  model TEXT NOT NULL,
  effort TEXT NOT NULL,
  escalated_by TEXT,
  status TEXT NOT NULL,
  summary TEXT,
  findings_count INTEGER,
  requests INTEGER,
  input_tokens INTEGER,
  cached_input_tokens INTEGER,
  output_tokens INTEGER,
  cost_usd REAL,
  deadline_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  report_token TEXT,
  claim_token TEXT,
  claimed_at TEXT,
  UNIQUE (change_id, evaluated_sha)
);

CREATE INDEX IF NOT EXISTS idx_agent_reviews_project_created
  ON agent_reviews (project_id, created_at);

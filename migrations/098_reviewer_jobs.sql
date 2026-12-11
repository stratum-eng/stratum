-- An AI review that runs after the fast gates instead of inside them (SI-33):
-- one row per (change, evaluation run, reviewer). The evaluation run records
-- the fast gates' verdict and leaves this row for a later queue message to
-- pick up, so a slow review no longer holds the evaluation's time budget.
--
-- `reviewer` is the kind of reviewer: 'llm' (the platform AI review) now, a
-- container reviewer that reports back through a signed callback later
-- (SI-105). `evaluated_sha` and `merge_base_sha` pin the revision the run
-- evaluated, so a job that starts after a new push can tell it is stale.
-- `mode` is how the review counts: 'blocking' holds the change in
-- `evaluating` until it lands, with the fast gates' results kept in `gate`;
-- 'advisory' records the verdict already and fills the pending `eval_runs` row
-- named by `placeholder_eval_run_id` when the review lands. `policy` is the
-- JSON policy the run was evaluated under, so the review uses the same one.
-- `deadline_at` is when an open job is failed by the sweep instead of waited
-- on. `superseded` marks a job whose run was replaced by a newer one.
--
-- Nothing creates a row yet: while the table is empty, evaluation behaves as
-- it did before it existed. No foreign keys, like `eval_runs`' siblings; the
-- project deletion cascade removes rows by `change_id`. The UNIQUE constraint
-- is what makes a redelivered "start the review" write a no-op.
CREATE TABLE IF NOT EXISTS reviewer_jobs (
  id TEXT PRIMARY KEY,
  change_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  reviewer TEXT NOT NULL,
  evaluated_sha TEXT NOT NULL,
  merge_base_sha TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('blocking', 'advisory')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'superseded')),
  attempts INTEGER NOT NULL DEFAULT 0,
  policy TEXT NOT NULL,
  gate TEXT,
  placeholder_eval_run_id TEXT,
  actor_user_id TEXT,
  deadline_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  reason TEXT,
  UNIQUE (change_id, run_id, reviewer)
);

-- The overdue sweep reads open jobs by deadline.
CREATE INDEX IF NOT EXISTS idx_reviewer_jobs_open ON reviewer_jobs(status, deadline_at);

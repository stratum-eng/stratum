-- Which model platform-paid AI review called for each evaluator run, so the
-- weekly review cost report can compare cost per review across models (SI-38).
--
-- Nullable, like the cost columns from 089: NULL means not known. That covers
-- runs from before this migration, evaluators that call no model, a review that
-- needed no model call (a lockfile-only change), and BYOK review.
ALTER TABLE eval_runs ADD COLUMN llm_model TEXT;

-- The weekly report reads one week of AI review rows; without this it scans
-- every evaluator run ever recorded.
CREATE INDEX IF NOT EXISTS idx_eval_runs_type_ran_at ON eval_runs(evaluator_type, ran_at);

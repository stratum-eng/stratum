-- Whether the policy an evaluator run was judged under let Stratum post the AI
-- review's findings as an inline GitHub review (SI-62).
--
-- The GitHub report on promotion is rebuilt from stored runs, with no policy
-- loaded, so the policy's `review.inlineComments` setting is kept next to the
-- verdict it applied to. 0 means the policy turned inline comments off; NULL
-- means the default, on, including every run written before this migration.
ALTER TABLE eval_runs ADD COLUMN inline_review INTEGER;

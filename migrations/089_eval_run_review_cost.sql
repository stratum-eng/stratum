-- What each evaluator run spent on a model, so a change page can show tokens
-- and dollars per review (SI-38).
--
-- `cost_records` already holds a change's token total, but not per run and not
-- in dollars: the price depends on the model, and only the budgeted provider
-- (src/billing/review-budget.ts) knows what it charged, including the cheaper
-- cached-input rate. These columns keep that figure next to the verdict it
-- paid for. (`prompt_tokens` / `completion_tokens` from migration 001 were
-- never written: the evaluator reports one token total, not the split.)
--
-- All nullable. NULL means "not known", not zero: runs written before this
-- migration, evaluators that call no model, and reviews paid on a project's
-- own provider key (BYOK), whose dollars are on someone else's bill.
ALTER TABLE eval_runs ADD COLUMN llm_tokens INTEGER;
ALTER TABLE eval_runs ADD COLUMN llm_tokens_estimated INTEGER;
ALTER TABLE eval_runs ADD COLUMN usd_micros INTEGER;

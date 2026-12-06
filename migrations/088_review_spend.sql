-- Dollar budgets for platform-paid AI review (SI-38, SI-53).
--
-- The token meter (`usage_periods`, migration 054) is an allowance that
-- follows a person and is enforced only when a billing service is configured.
-- These budgets are the operator's own spend ceiling and hold on every
-- instance: a monthly cap across the whole platform and a daily cap per
-- project, both in dollars, because the operator's bill is in dollars and the
-- price per token differs by model.
--
-- One row per (scope, period):
--   scope 'platform'           period 'YYYY-MM'     (UTC month)
--   scope 'project:<id>'       period 'YYYY-MM-DD'  (UTC day)
--
-- Spend is integer micro-dollars so concurrent UPSERTs add exactly; a REAL
-- column would drift under thousands of fractional-cent additions.
--
-- No foreign key to a project: a deleted project's daily rows are harmless,
-- and the platform month must not be refunded by deleting the projects that
-- spent it, the same reason `usage_periods` survives the project cascade.
CREATE TABLE IF NOT EXISTS review_spend (
  scope TEXT NOT NULL,
  period TEXT NOT NULL,
  usd_micros INTEGER NOT NULL DEFAULT 0 CHECK (usd_micros >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope, period)
);

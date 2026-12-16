-- SI-262: which version of the Terms of Service an account accepted, and when.
--
-- terms_version: the `last_updated` date (YYYY-MM-DD) of docs/legal/terms.md
--   that the person agreed to, either on the sign-up form or by pressing OK on
--   the notice shown when the terms change. NULL for accounts made before this
--   column, made while LEGAL_PAGES_ENABLED was off, or provisioned by SCIM or
--   SSO, where nobody was shown the terms.
-- terms_accepted_at: when that happened (ISO 8601). Set together with
--   terms_version.
--
-- Additive only: both columns are nullable with no default, so no row is
-- rewritten, and code deployed before this migration (which never names
-- them) keeps reading and inserting users as before.
ALTER TABLE users ADD COLUMN terms_version TEXT;
ALTER TABLE users ADD COLUMN terms_accepted_at TEXT;

-- Migration 091: when a promotion notice last failed to go out (SI-54).
--
-- The five-minute sweep retries a notice that could not be sent (migration
-- 090). Without this, the oldest notices that keep failing would be picked
-- first on every run and fill the batch, so newer ones would never go out. A
-- failed attempt is stamped here; the sweep waits a while before trying that
-- change again and takes changes never tried first. Cleared when a notice
-- goes out, on a new revision, on promotion and on erasure.
ALTER TABLE changes ADD COLUMN promotion_notice_attempted_at TEXT;

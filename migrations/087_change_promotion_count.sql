-- Migration 087: how many times a change has been promoted.
--
-- Every write that marks a change `promoted` increments it, including a
-- re-promotion that publishes the same revision again. An inline re-evaluation
-- that began on a promoted change may replace `promoted` with its verdict only
-- if no promotion has happened since it began (Stratum issue #2). The
-- published head SHA cannot tell a same-revision re-promotion apart; this can.
ALTER TABLE changes ADD COLUMN promotion_count INTEGER NOT NULL DEFAULT 0;

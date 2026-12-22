-- Migration 119: change emails (SI-362) know a claim from a sent email, and
-- keep their hourly limit in D1.
--
-- A delivery claims a revision's row before it sends. If a step before the
-- send failed and giving the claim back failed too, the row stayed forever and
-- that revision was never emailed. Now a claim is written as 'claimed' and
-- marked 'sent' just before the email goes to the mail service, so a row still
-- 'claimed' means the send never started, and a later delivery may take it over
-- once it is old enough. Rows written before this migration count as sent.
--
-- The hourly limit was a KV key, read and then written, so two deliveries
-- could both find no key and both send, and giving the hour back could remove
-- another delivery's key. Here it is one row per change and kind, taken with a
-- single statement that only succeeds while no live hour exists, and given back
-- only by the delivery whose token it holds.
--
-- Additive only. An hourly KV key written before this release is still read
-- until it runs out; none is written any more.

ALTER TABLE change_notification_sent
  ADD COLUMN state TEXT NOT NULL DEFAULT 'sent' CHECK (state IN ('claimed', 'sent'));

-- One row per change and kind: when its current hour ends (epoch ms), the
-- random token of the delivery that started it, and whether that delivery got
-- as far as the send (1) or not yet (0). An hour whose delivery never got to
-- the send and could not give it back is taken over on the same terms as a
-- stale claim, so it can't hold back the retry of that claim. Deleted with the
-- change's project.
CREATE TABLE IF NOT EXISTS change_notification_hourly (
  change_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('review_blocking', 'merged')),
  until_ms INTEGER NOT NULL,
  token TEXT NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0 CHECK (sent IN (0, 1)),
  PRIMARY KEY (change_id, kind)
);

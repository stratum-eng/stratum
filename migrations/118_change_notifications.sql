-- Migration 118: the opt-in change emails (SI-344) keep their settings and
-- their "already sent" markers in D1 (SI-354).
--
-- Until now both lived in KV. A setting was one JSON record per person, so an
-- unsubscribe (which turns one kind off) had to read the record and write it
-- back whole, and two writes at once could undo each other. Here each kind is
-- its own column, and an unsubscribe updates only its own.
--
-- The sent marker was a KV key with a 30-day expiry, read and then written,
-- so it could be forgotten and two deliveries could both pass the read. Here
-- it is a row that never expires, claimed with INSERT ... ON CONFLICT DO
-- NOTHING: exactly one claim of a (change, kind, revision) ever succeeds.
--
-- The hourly limit stays in KV: it is meant to expire.
--
-- Additive only. Existing KV settings are still read for a person with no row
-- here, and copied over on their next save.

-- One row per person who has saved a setting. No row means both off, unless
-- an older KV record says otherwise.
CREATE TABLE IF NOT EXISTS change_notification_prefs (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  review_blocking INTEGER NOT NULL DEFAULT 0 CHECK (review_blocking IN (0, 1)),
  merged INTEGER NOT NULL DEFAULT 0 CHECK (merged IN (0, 1)),
  updated_at TEXT NOT NULL
);

-- One row per email sent (or being sent) for a change, kind and revision.
-- Removed again when the send fails. Deleted with the change's project.
CREATE TABLE IF NOT EXISTS change_notification_sent (
  change_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('review_blocking', 'merged')),
  revision TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  PRIMARY KEY (change_id, kind, revision)
);

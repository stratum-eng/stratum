-- SI-293: a merge freeze for one project.
--
-- A row means merges into the project are frozen: every merge path
-- (`POST /api/changes/:id/merge` and the batch merge) refuses with
-- `409 MERGE_FROZEN` while it exists, for people and agents alike, forced or
-- not. Lifting the freeze deletes the row. A project admin turns it on and
-- off; both are recorded in `audit_log` (`project.merge_frozen` and
-- `project.merge_unfrozen`) in the same batch as the write.
--
-- In D1 rather than on the project's KV entry, which is where most project
-- settings live, because KV is eventually consistent across locations: a
-- freeze written in one place could leave a merge in another going through for
-- up to a minute. The freeze exists for the minutes around a cutover or a
-- rollback, so it has to hold as soon as the admin's request returns.
--
-- reason: the admin's own words, at most 200 characters, control characters
--   removed. NULL when none was given.
-- frozen_by: the admin's user id. Rewritten to the erasure sentinel when that
--   account is deleted, like the other columns that name a person.
-- frozen_at: when (ISO 8601).
--
-- Additive only: a new table, which code deployed before this migration never
-- reads.
CREATE TABLE IF NOT EXISTS project_merge_freezes (
  project_id TEXT PRIMARY KEY,
  reason TEXT,
  frozen_by TEXT NOT NULL,
  frozen_at TEXT NOT NULL
);

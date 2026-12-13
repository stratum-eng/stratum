-- Workspaces being deleted (SI-147). The nightly sweep and the workspace
-- delete write a row here before they remove the workspace's KV entry, and a
-- new change reads it after its own row is written. D1 has one primary, so
-- whichever of the two runs second sees the other: either the delete finds the
-- change and keeps the workspace, or the change finds the row and is closed.
-- The KV entry alone cannot settle this, since a KV delete can take a minute
-- to reach other locations.
--
-- attempt_id: one per delete attempt, so a delete that keeps the workspace
--   removes only its own row, never the mark of another delete still running.
-- workspace_key: the workspace's KV key, `workspace:<project id>:<name>`.
-- workspace_created_at: the createdAt of the entry being deleted, so a new
--   workspace later made with the same name is not mistaken for this one.
-- started_at: ISO 8601. A row counts for 15 minutes; the sweep purges rows
--   older than a day. A delete that keeps the workspace removes its row.
CREATE TABLE IF NOT EXISTS workspace_deletions (
  attempt_id TEXT PRIMARY KEY,
  workspace_key TEXT NOT NULL,
  workspace_created_at TEXT NOT NULL,
  started_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workspace_deletions_workspace
  ON workspace_deletions (workspace_key, workspace_created_at, started_at);

CREATE INDEX IF NOT EXISTS idx_workspace_deletions_started_at
  ON workspace_deletions (started_at);

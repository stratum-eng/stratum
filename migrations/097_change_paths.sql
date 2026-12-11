-- The files each change's evaluated diff touches (SI-59), so two open changes
-- that edit the same file can each show the other before either merges.
--
-- One row per (change, path), replaced as a set by each evaluation whose
-- verdict lands, and capped per change. The (project_id, path) index is what
-- finds another change touching the same path without scanning the project.
-- Derived data: the next evaluation rebuilds it, so it is left out of backups
-- (see BACKUP_EXCLUDED_TABLES).
CREATE TABLE IF NOT EXISTS change_paths (
  change_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY (change_id, path)
);

CREATE INDEX IF NOT EXISTS idx_change_paths_project_path ON change_paths(project_id, path);

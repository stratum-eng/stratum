-- How big each project's repository is (SI-68), so project settings can show
-- it against the storage limit.
--
-- Cloudflare Artifacts reports no repository size, so the nightly backup
-- measures it: the bytes of the git objects its full clone stored. It lives on
-- `backup_state`, the backup's own per-project row, because the backup is what
-- writes it, and like the rest of that row it is left out of backups: the next
-- run measures it again.
--
-- repo_bytes: the measured size in bytes. NULL until a backup has measured the
--   project, or when the backup could not clone it.
-- repo_bytes_at: when it was measured, as an ISO 8601 timestamp.
ALTER TABLE backup_state ADD COLUMN repo_bytes INTEGER;
ALTER TABLE backup_state ADD COLUMN repo_bytes_at TEXT;

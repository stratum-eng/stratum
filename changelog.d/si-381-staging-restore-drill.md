### Added
- **Staging runs the backup restore drill on its own every week.** On Mondays,
  right after the 04:00 UTC backup, staging restores each pinned repository
  (`BACKUP_PINNED_PROJECTS`) from that run into a scratch repository, checks its
  branches and tags against the backup's manifest, and deletes the scratch
  repository. Admins read the last 12 results at `GET /api/admin/restore/drill`.
  A failed check, or a scratch repository left behind, opens an operational
  alert in `OPS_ALERT_PROJECT`, and the next passing drill closes it. It never
  runs outside staging, and with no pinned project it records that it had
  nothing to drill. A manual drill is still needed after changes to the restore
  code; see `docs/runbooks/backup-restore.md`.

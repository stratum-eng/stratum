### Added
- **A project that follows GitHub catches up within the hour when a push webhook is lost.** Once an hour Stratum reads the head of each following project's default branch on GitHub (one GitHub API read per project) and compares it with the commit it last synced. When they match, nothing else happens. When GitHub is ahead, the same sync a push would start runs, and the sync history records it as `auto` with the reason `missed webhook`. It covers layer-mode projects (no push mirror) with auto-sync on or linked to the Stratum GitHub App, reads with the App's token for that one repository where there is one and anonymously otherwise (never for a private repository), checks at most 200 projects an hour, the ones checked longest ago first, and stops early on a GitHub rate limit. Before this, a lost webhook left a project behind until the daily auto-sync, or until the next push when auto-sync was off.
- **Sync history says how each sync started.** `GET …/sync/history` entries carry a `reason` (`missed webhook`) beside `trigger` when there is one, and the sync page now lists past syncs with a Trigger column, for example "Auto (missed webhook)". Migration 121 adds the nullable `reason` column to `sync_history`; existing rows are unchanged.

### Changed
- **The sync settings page says when syncs run instead of offering a frequency.** The "every 5, 15, 30 or 60 minutes" selector is gone, since nothing read it. The page now says: pushes sync as they happen, Stratum also checks hourly for a missed push, and runs a full sync daily at 06:00 UTC.

### Deprecated
- **`syncFrequency` in `POST …/sync/settings` is ignored.** It is still accepted, stored and echoed back for compatibility, and still validated as a positive whole number, but it does not change when syncs run.

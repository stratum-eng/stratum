### Added
- **Break-glass resync dry run.** `POST /api/projects/{namespace}/{slug}/resync`
  accepts `{"dryRun": true}`. It runs every check the real resync runs (the
  same admin-only permission, the GitHub App's access, both branches, the
  pinned commit, the fast-forward test) and answers with both heads, the number
  of commits that would come in and the first 20 of them, or with the refusal
  the real call would give. Nothing changes: no branch moves, no event or
  webhook is sent, and the mirror is left as it is. Each dry run writes one
  `branch.resync_dry_run` audit entry. The break-glass runbook now runs it
  before the real resync.

### Added
- **The staging restore drill brings its own repository.** The weekly drill no
  longer waits for someone to pin a project on staging. It keeps a small
  repository of its own, `stratum.restore-drill-fixture`, with a fixed history (three
  commits, a second branch, a lightweight and an annotated tag), creates it on
  its first run, backs it up into that day's backup and restores it with the
  pinned repositories each Monday. If the fixture's branches or tags have moved,
  the drill recreates it and says so in its result. The fixture is not a
  project and appears nowhere in the app. Production still never runs the
  drill. See `docs/runbooks/backup-restore.md`.


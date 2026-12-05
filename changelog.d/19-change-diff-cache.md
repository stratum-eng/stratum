### Fixed
- **The change page opens quickly again.** It recomputed the change's diff, two
  repository clones and a history search, on every view, which took 5 to 8 seconds.
  The diff is now saved when the change is evaluated, keyed by the workspace's
  commit, so a view only reads the two repositories' branch tips. When the project
  has moved on since, the saved diff is shown at once and the "commits behind"
  count is brought up to date in the background.

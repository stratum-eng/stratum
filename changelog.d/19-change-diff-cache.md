### Fixed
- **The change page opens quickly again.** It recomputed the change's diff, two
  repository clones and a history search, on every view, which took 5 to 8 seconds.
  The diff is now saved when the change is evaluated, keyed by the workspace's
  commit, so a view that finds it saved only reads the two repositories' branch
  tips. A saved diff expires after a week and is then computed on the next view
  and saved again; one over 5 MiB is never saved, so it is computed on every view. When the project has moved on since,
  the saved diff is shown at once, marked as possibly out of date, and brought up
  to date in the background; the page says so too when it cannot read the
  project's branch to check.

### Fixed
- **The change page opens quickly again.** It recomputed the change's diff, two
  repository clones and a history search, on every view, which took 5 to 8 seconds.
  The diff is now saved when the change is evaluated, keyed by the workspace's
  commit, so a view that finds it saved only reads the two repositories' branch
  tips. A diff that was never saved (too large, or expired after a week) is still
  computed on the first view and saved then. When the project has moved on since,
  the saved diff is shown at once, marked as possibly out of date, and brought up
  to date in the background; the page says so too when it cannot read the
  project's branch to check.

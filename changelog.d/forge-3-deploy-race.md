### Fixed
- **Production can no longer be left on an older commit when two merges land close together.**
  The main-branch pipeline now runs one run at a time in push order and never cancels a deploy
  in progress, and each deploy first checks that its commit is still `main`'s head. A run that
  has been overtaken skips its deploy, says so in its summary, and leaves it to the newer run
  queued behind it. Re-running an old run no longer redeploys its older commit over a newer one.

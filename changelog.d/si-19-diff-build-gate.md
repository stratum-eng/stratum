### Fixed
- **One change diff is built at a time per Worker.** When the server falls back to cloning both
  repositories to build a change's diff, two such builds at once (a change page beside that
  change's evaluation) could exhaust the Worker's memory and fail with Error 1102. Diff builds in
  one Worker now wait for each other instead.

### Fixed
- **Opening a change while it is being evaluated no longer fails with Cloudflare error 1102, and
  its evaluation is no longer killed by it.** The page built the change's diff from two in-memory
  clones while the evaluation was building the same diff; two builds at once exceeded the Worker's
  memory, which also left the evaluation `evaluating` until it was sent again into the same
  collision. A change being evaluated now shows its last saved diff, or says the diff is coming;
  diff builds in one Worker run one at a time; and the evaluation queue runs one evaluation at a
  time. A build that would wait more than 90 seconds for another fails instead of starting
  alongside it: the page then shows no diff for that view, a queued evaluation is retried, and
  `POST /api/changes/{id}/evaluate` (inline) or a check re-run answers `503 DIFF_BUILD_BUSY`
  with `Retry-After`. A build whose request was cancelled midway, and so never finishes, stops
  holding up the others within 30 seconds.

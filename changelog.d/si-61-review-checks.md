### Added
- **Named review checks.** A `review.checks` list in `.stratum/policy.yaml` asks
  Stratum Review up to five pass/fail questions on every change, each with a
  reason, answered in the same model call as the review. A failing check in
  `error` mode fails the AI review; one in `warning` mode is reported only. On a
  pull request each check gets a row in Stratum's evaluation comment and a
  `stratum/review/<name>` commit status. A check the reviewer did not answer is
  reported as failed.

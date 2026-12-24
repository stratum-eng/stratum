### Changed
- **The review eval runs only when a maintainer asks.** Opening a pull request that touches the review code, or marking it ready, no longer starts a paid eval run. Add the `run-review-eval` label to run it once (remove and add it again to re-run), or start it from the Actions tab; otherwise a "Review eval skipped" job says how in its summary.
- **Stratum's own review gate leaves out the review eval's case files.** They are recorded diffs of old pull requests, so reviewing them cost money and reviewed old code.

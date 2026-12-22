### Changed
- **The review eval can review as production does.** `npm run eval:review -- --model ID+policy`
  (or `--policy FILE`) reviews each case under the repository's `.stratum/policy.yaml`: its `llm`
  settings, the whole policy as policy context, `.stratum/review.md` as review guidance and the
  policy's review checks, with the model from the command line. Without it a run keeps the gate's
  bare defaults, as before. Case descriptions no longer show the reviewer the `## Stratum review`
  block that promotion adds to GitHub pull requests, since production's gate never sees it.

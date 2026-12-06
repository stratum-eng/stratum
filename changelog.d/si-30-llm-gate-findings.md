### Changed
- **The AI review reports findings with a file, line and severity, and fails a change on them.**
  Each finding names where the problem is, how serious it is (`blocker`, `major`, `minor`
  or `nit`) and how sure the reviewer is. A change fails the review when a `blocker` or
  `major` finding has confidence 0.7 or more, or its score is below the policy's
  `threshold`; the model's own pass/fail is no longer trusted on its own. Findings appear
  on the change page and in the pull request comment, most severe first. The reviewer now
  also reads the change's title and description, marked as the author's text, and is asked
  for up to 3,000 output tokens: Workers AI had been stopping it at 256, which cut off
  thorough answers and failed them.

### Fixed
- The evaluation comment's footer linked `stratum.dev`; it now links `usestratum.dev`.

### Fixed
- **Hosted AI review gets its full instructions again.** Since the dollar caps on
  platform-paid review landed, the budget wrapper dropped the evaluator's call
  options, so Workers AI reviews ran without the verdict JSON schema, the named
  checks schema, the evaluator's output budget and the reasoning effort. They now
  reach the model. Calls made in parallel for one review also count each other
  against the caps, so they cannot together pass a cap only one of them fits
  under. (SI-38)

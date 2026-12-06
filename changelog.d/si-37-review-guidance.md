### Added
- **Teach Stratum Review your project's rules.** The `llm` evaluator now follows
  guidance from `.stratum/review.md` and from a new `review:` block in
  `.stratum/policy.yaml`, with `instructions` for every review and
  `pathInstructions` that apply only when a change touches matching files. The
  guidance is read from the base branch, capped at 8,000 characters per review,
  and fenced as repository configuration: it can steer what the reviewer looks
  for but cannot change the verdict format, the threshold or the secret scan.
  Anything cut or unusable is named in the review's findings.

### Security
- **`.stratum/review.md` is protected configuration.** A change that edits it
  needs a person's approval and cannot be force-merged, like a change to
  `.stratum/policy.yaml`.

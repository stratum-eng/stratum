### Added

- `block` in the policy's `llm` entry: `[blocker]` or `[blocker, major]`. With it set, the AI review passes or fails a change on findings of those severities alone, not on its score, so `[blocker]` lets a change with only major findings through while still listing them. Unset, the review blocks as before (SI-131).

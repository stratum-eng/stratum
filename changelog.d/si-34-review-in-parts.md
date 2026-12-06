### Fixed
- **AI review no longer passes a change it only partly read.** The `llm` gate kept the first
  `maxDiffChars` of the diff, sorted by path, and judged the change on that: a 484,150-character
  change passed after the model had read 48,000 characters of it. A diff larger than the window is
  now reviewed in several calls, never truncated. Lockfiles, generated files and vendored code are
  left out and listed; the rest is read most important first (`.stratum/`, `.github/`, migrations
  and security-sensitive code, then `src/`, other code, tests, config, docs); a file larger than
  the window is split at hunk boundaries. Every part must pass, and the verdict says which files
  were reviewed and which were left out. A part that returns no verdict, or a review whose
  deadline passes before a part can start, fails the gate and names the files no part read; no
  provider call starts after the review's deadline. (Stratum issue #34)

### Added
- **`maxReviewChars` and `ignore` on the `llm` evaluator.** `maxReviewChars` is the cost ceiling:
  the total diff characters one review may read across its calls (default eight windows, at most
  twelve windows or 1,000,000). A change the ceiling stops short of is never passed: the verdict
  fails, says it is a partial review, and names the files nobody reviewed. `ignore` adds globs for
  files the review leaves out, on top of the built-in lockfile, generated and vendored list; it
  never applies to `.stratum/` or `.github/`. A change made only of such files is passed without a
  model call, and the reason says so.

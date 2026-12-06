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
- **File names with a line break are quoted in the change diff.** Stratum's change diff wrote
  file names as they are, so a name containing a line break split its header across lines, and the
  rest of the name could read as a header for a different file. The review would then file that
  file's content under the wrong name. Names with a control character, a double quote or a
  backslash are now quoted the way git quotes them, every diff reader in Stratum reads that form,
  and `git apply` still rebuilds the change from it.

- **The hosted AI review now gets its output budget and JSON schema.** The review budget wrapper
  on the hosted instance dropped the call's options, so Workers AI answered on its 256-token
  default without the verdict schema, the `maxOutputTokens` or the `reasoningEffort` a policy set.
  It now passes them through, and parts of one review that run at once each count the others'
  admitted estimates against the spend caps, so they cannot together go past a cap that only one
  fits under.

### Added
- **`maxReviewChars` and `ignore` on the `llm` evaluator.** `maxReviewChars` is the cost ceiling:
  the total diff characters one review may read across its calls (default eight windows, at most
  twelve windows or 1,000,000). A change the ceiling stops short of is never passed: the verdict
  fails, says it is a partial review, and names the files nobody reviewed. `ignore` adds globs for
  files the review leaves out, on top of the built-in lockfile, generated and vendored list; it
  never applies to `.stratum/` or `.github/`. A change made only of such files gets no model call
  and the reason says so; it passes unless something else blocks it, such as a named check in
  `error` mode (which has nothing to be answered from) or an earlier blocking finding a follow-up
  could not see fixed.

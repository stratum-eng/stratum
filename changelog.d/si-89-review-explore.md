### Added
- **The AI review can read the repository itself before its verdict.** Set `explore: true` on the
  `llm` entry and the reviewer may ask to read files or line ranges, search for a word or list a
  directory at the change's commit, at most three rounds and 30,000 characters of results, before
  it answers. Off by default while the review evals measure whether it finds more problems.

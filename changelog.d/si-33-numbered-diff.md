### Changed
- **The AI review reads the diff with line numbers.** Each added or unchanged line is sent to
  the `llm` evaluator with its line number in the new file, so a finding names the line the
  model read instead of one it counted from the hunk header. A part of a large diff that the
  numbers would push past its window is sent without them.

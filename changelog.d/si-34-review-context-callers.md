### Added
- **The AI review's repository context now includes callers and tests.** With `llm.contextChars`
  set, each review call also shows the code elsewhere that uses what the change edits, adds or
  removes: its callers first, then the tests that exercise it, found by searching the repository at
  the change's commit. A bug that only shows where a changed function is called can now be seen.
  Context stays off unless a policy turns it on.

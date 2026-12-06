### Changed
- **Repository context for the AI review is now off unless a policy turns it on.** Set
  `llm.contextChars` (24,000 is a good value) to have each review call read the changed files, the
  definitions they use and your `AGENTS.md` rules. On Stratum's own review evals the context did not
  yet find more problems, and it adds about half again the tokens each review reads.

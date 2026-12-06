### Added
- **The AI review reads the code around a change, not just the diff.** Each review call now also
  carries, from the change's own commit, the rule sections of the repository's `AGENTS.md` (or
  `CLAUDE.md`), each changed code or config file whole or the declarations around each change, and
  the definitions of what the change imports from elsewhere in the repository, every line numbered.
  Bugs that only show with the surrounding code (a race with a function the diff does not touch, a
  caller's assumption, a written project rule) can now be found. A call carries about as much
  context as diff, up to the new `llm.contextChars` policy setting (default 24,000 characters;
  `0` turns it off). If the files cannot be read, the review goes on with the diff alone.

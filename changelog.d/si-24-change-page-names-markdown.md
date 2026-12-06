### Fixed
- **The change page names people and agents, renders Markdown, and fits a phone.**
  Reviewers and comment authors appear as `@handle`, and agents by their name with
  an "agent" tag, instead of internal ids. The change description, review comments
  and comments render as Markdown through the same sanitized renderer as the README,
  rather than as raw text. Evaluators read "Secret scan", "Diff", "Tests" and "LLM
  review" rather than their ids. The page no longer scrolls sideways on a 390px
  phone, and a change that came from a pull request on GitHub now says it was
  imported from that pull request, not promoted to it.

### Added
- **You're told when a change is waiting on you to promote it.** A change that
  edits GitHub workflows or the merge-protection config can only be promoted by
  a person signed in, so an agent's attempt is refused. Stratum now emails the
  person the agent or API connection acts for, with a link to the change, the
  first time that happens for a revision, and once more if it is still waiting
  a day later. The change page says who was emailed and when, and the Changes
  list marks the change as needing a person. The gate itself is unchanged.

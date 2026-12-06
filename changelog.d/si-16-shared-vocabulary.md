### Changed
- **Activity says who did what (SI-16).** Each row names the person (@handle), the agent (with an
  "agent" tag) or System, then what happened with the change linked by its title and issues
  linked by number. A run of identical system events, like ten syncs in a row, folds into one row
  with a count, and every description starts on the same edge.
- **Issues use the shared status colours.** The state badge only appears in the All view, where
  it tells rows apart; a linked change shows its title instead of its id, on the list and on the
  issue page.
- **The repository page's sync card is one line.** "Forked from acme/api · Up to date · synced 4h
  ago at abcdef1 · auto-sync on" sits under the header, with any sync error beneath it. The badge says "Up to date" only after
  an upstream check found nothing new, and a failed sync keeps "Updates available" beside it.

### Changed
- **The Changes list now leads with what each change is waiting on.** It opens on the changes
  still in flight, grouped as Waiting on you (or a maintainer), Waiting on the author, Checking
  and In review on GitHub, each with a line saying what happens next. Merged, Closed and All
  tabs show their counts, and an author menu and a text filter narrow any of them. Every row
  shows a plain status ("Ready to promote", "Needs changes", "Draft PR"), the title with the
  workspace beside it, the author (with an agent tag), how many gates passed, the pull request
  and the last activity, plus one line when something needs attention ("1 of 3 gates failed:
  LLM review", "Changes requested by @x", "Evaluation didn't finish"). On a phone every row
  shows all of that without scrolling sideways. A promoted change whose pull request was merged
  or closed on GitHub now sits on the Merged or Closed tab.

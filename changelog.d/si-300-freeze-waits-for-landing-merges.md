### Fixed
- **A merge freeze now stops, or waits out, a merge that is already pushing.**
  Before, a merge whose final push was under way when the freeze was written
  could still land a few seconds later. Every merge now holds a short lease
  from its last freeze check until it is recorded as merged, and freezing waits
  (up to about 30 seconds) for any merge holding one. The freeze answer says
  whether every such merge finished (`settled`), names the changes that merged
  while the freeze was being set (`landedWhileFreezing`), and, when it could
  not confirm, tells the admin to check that `main` has stopped moving. The
  freeze stands either way. A freeze stops merges only: the post-merge check of
  a merge that landed before it can still push an automatic revert.

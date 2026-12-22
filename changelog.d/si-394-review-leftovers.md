### Fixed
- **The staging restore drill cleans up after itself in one more case.** If building the drill's fixture history fails after its repository was created, the empty repository is deleted, so the next weekly pass starts clean. An error that carries a non-Artifacts code no longer counts as a missing fixture.
- **The hourly missed-push check stops at its time limit even after slow lookups.** It now checks the limit again just before each GitHub read, so a run can't start a read after its deadline.

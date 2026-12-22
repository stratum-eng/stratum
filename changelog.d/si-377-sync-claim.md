### Fixed
- **One sync per project, even when requests arrive together.** The claim that
  makes a push and a manual sync stand aside while a sync runs is now taken and
  released in single database statements. Two pushes arriving at once start one
  sync, and a cancelled or dropped sync that ends just as a newer sync starts no
  longer clears the newer sync's claim. A sync that ends without queuing (no new
  commits, a failed check) frees the project at once.

### Fixed
- **Two moves of one project into different organizations can no longer both finish.** A move now claims the project in its Durable Object before writing, and a second move to another org is refused with `MOVE_IN_PROGRESS` until the first is done. Under the claim the project is read again, so a move started from a stale copy is refused instead of putting the project at a second path.

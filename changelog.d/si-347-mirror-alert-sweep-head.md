### Fixed
- The mirror alert sweep reads Stratum's head again before closing a project's second mirror alert, so a merge that lands between the two closes keeps the second alert open instead of closing it early.

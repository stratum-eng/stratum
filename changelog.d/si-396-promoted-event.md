### Fixed
- **A `change.promoted` webhook event is no longer lost after a brief database error.** If recording the pull request link failed once but the promotion's next write recorded it, the event is now still sent.

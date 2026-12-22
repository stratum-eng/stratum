### Fixed
- **Import metrics count the first day of each window.** The 24-hour, 7-day and
  30-day counts, the 30-day error types and the health check's 24-hour failure
  count compared SQLite timestamps against ISO boundaries as text, so rows from
  the window's first day were left out. They are now counted. The active-imports
  count also includes imports that are syncing.

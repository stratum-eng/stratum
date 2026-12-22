### Fixed
- **Change emails: settings and "already sent" records now live in the
  database.** Turning off one kind of change email from its link no longer
  risks turning the other kind back on when two changes land at once, and a
  commit whose AI review was already emailed is never emailed again, even
  months later or when the same event arrives twice. Account deletion removes
  these settings, and the account download includes them. Settings saved
  before this release keep working and move over on their next change.

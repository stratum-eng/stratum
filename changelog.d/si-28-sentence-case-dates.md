### Fixed
- **One voice and one date format across the app.** Buttons, headings, labels, badges and the
  navigation are in sentence case ("New project", "Sign in", "Check for updates"), field labels on
  the sync page are no longer shouted in capitals, and stored values such as a sync run's status
  or an activity actor are shown in words. Dates on the dashboard, sync, issues, activity,
  webhooks, tags, the repository page and import logs now read "4h ago" under a week and
  "Dec 5, 2026" after, with the exact UTC time on hover, instead of the server's locale format
  with seconds.
- **Cancel sits beside the button it backs out of.** On the new issue and new project pages,
  Cancel moved from the page header (on a phone, above the tabs and a screen away from the form)
  into the form's own action row, next to "Open issue" or "Create project".
- The sync page says "Not synced yet" rather than "N/A" for a project with no synced commit.

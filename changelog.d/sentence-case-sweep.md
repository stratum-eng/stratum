### Changed
- **Sentence case and one date format on the rest of the app.** Activity, webhooks, tags, branches,
  the repository page, import progress, diffs, single sign-on and the website header now use
  sentence case and show stored values in words. Their dates read "4h ago" under a week and
  "Dec 5, 2026" after, with the exact UTC time on hover, like the rest of the app.
- **Import logs keep their clock times.** Log lines show the UTC time of day ("13:42:05") so lines
  seconds apart stay distinct, and the error count reads "1 error" rather than "1 errors".
- **The repository page's recent commits fit a phone.** The author column folds away under 640px
  so the written date has room.

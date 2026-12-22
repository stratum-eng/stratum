### Fixed
- **Change emails: a failed attempt no longer blocks a commit's email for
  good, and two emails can't slip out in the same hour.** If preparing a
  change email failed and the cleanup after it failed too, that commit was
  never emailed; now another attempt picks it up after ten minutes, and a
  commit whose email was already handed to the mail service is still never
  emailed twice. The once-an-hour limit per change is now kept in the
  database, so two deliveries at the same moment can't both send, and one
  delivery can't lift the limit another one set.

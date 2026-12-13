### Fixed
- **A pull request imported while an account is being deleted no longer records that account's email.** Mirror imports now leave out commit authors whose account is marked for deletion, checked in the same write, so they can't put back an email the deletion just erased from recorded commit authors (SI-196).

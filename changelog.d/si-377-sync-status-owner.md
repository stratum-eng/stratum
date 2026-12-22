### Fixed
- **A sync that starts while another holds the project no longer takes over its
  status.** It used to mark the project "in progress" under its own name, and
  the sync that held the project then could not clear that mark when it was
  cancelled, so the project read "syncing" until the mark expired.

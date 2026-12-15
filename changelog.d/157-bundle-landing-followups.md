### Fixed
- **A bundle refused because the workspace moved now answers 409.** Committing a git bundle while another commit lands on the workspace used to come back as a 500 "Internal error"; it now answers 409 with the reason, so the caller knows to rebuild the bundle on the new head and send it again. A refused bundle also no longer removes a pack the server's copy of the workspace already held.

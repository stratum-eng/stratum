### Added
- **Give teammates write access from the org's members page.** Org admins now see the organization's teams on the members page and can create a team with read, write or admin permission, add and remove members, and delete a team, each recorded in the audit log like the team API. The members and invites pages say that a Member can read every project and needs a team with write permission to make changes (SI-281).

### Changed
- **A read-only org member's agent is told how to get write access.** Creating a workspace, committing or opening a change on an org project that the caller can read but not change now answers 403 with code `PROJECT_READ_ONLY` and "You can read this project but not change it. An org admin can add you to a team with write permission.", instead of a bare "access denied" or "not found". Anyone outside the org gets the same answer as before (SI-281).

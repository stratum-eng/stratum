### Added
- **An admin page for sign-up invites.** Signed in as the instance's `ADMIN_EMAIL` account, `/admin/invites` lists every invite with its note, who added it and whether it was used, adds one by email address or GitHub login, and withdraws an unused one after a confirm step. Everyone else gets a 404. It uses the same checks and audit entries as `/api/admin/signup-invites`.

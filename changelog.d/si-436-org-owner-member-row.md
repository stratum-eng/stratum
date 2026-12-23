### Fixed
- **Creating an organization adds its owner as an admin member in the same write.** If that write fails, no organization is left behind; the request answers with the usual "could not be created" error.
- **An organization's owner can always find and invite to it.** The GitHub App setup page's "Link to" list and the Organizations card in Settings now include every organization you own or administer, and the owner can send invites (from the API and the org's invites page) even if their own member record is missing. Invites the owner sent can be accepted.

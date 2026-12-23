### Added
- **`GET /api/users/me` describes the credential that called it.** Its answer now carries `credential`: the kind (`api_token`, `legacy_key`, `oauth_grant` or `session`), the scope, when it expires (null for never) and, for an API token, whether it is bound to a project or org. Only the calling credential is described, never its secret or id.

### Changed
- **The cutover preflight checks the token you run it with, and the release token's lifetime.** `npm run cutover:check -- preflight` passes the operator's token only when it is a person's `read_write` token with admin on the project that lasts more than 24 hours past the planned window, and says which part is missing otherwise. It also reads the organization's maximum token lifetime: under 30 days it warns with the date by which a `STRATUM_API_TOKEN` made on cutover day must be renewed. The token itself is never printed.

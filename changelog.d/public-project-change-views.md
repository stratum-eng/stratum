### Security
- **Readers of a public project no longer see what a change cost.** For someone who cannot write to the project, `GET /api/changes/{id}` (and the MCP tool `stratum_get_change`) returns no `costs`, and its evaluation runs leave out tokens, dollars and the paid model that reviewed it; the change page leaves out the Resource usage card. Who was emailed about a change waiting on a person to promote it, and the raw error from closing a mirror pull request, are also for writers only.
- **The project API no longer gives readers the storage remote.** `GET /api/projects/{namespace}/{slug}` includes `remote`, an internal address naming the Cloudflare account, only for callers who can write to the project. Everyone else clones from `/<namespace>/<slug>.git`.
- **An org's IP allowlist is shown to its admins only.** `GET /api/orgs/:slug` returned the allowlist to every member; it now leaves it out unless the caller is an admin or the owner.

### Changed
- **The change page offers its actions only to people who can take them.** A reader of a public project no longer sees Reject change, Promote to GitHub or Run evaluations again, which the server refused for them anyway.
- **`GET /api/projects/{namespace}/{slug}/provenance` caps `limit` at 200**, like the activity feed.

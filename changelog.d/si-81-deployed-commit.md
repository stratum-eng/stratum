### Added
- **The health check says which commit is live.** `GET /api/health` and
  `GET /api/health/simple` now return `deployed`: the release, the commit the
  Worker was built from, and the Worker Version and when it was uploaded.
  `stratum_whoami` returns the same block as `server`. `wrangler deploy` stamps
  the commit from `STRATUM_BUILD_COMMIT`, or `GITHUB_SHA` in GitHub Actions; a
  deployment built without either reports `commit: null`.
- **`npm run is-live -- <commit> [staging|production]`** answers whether a commit
  is on each deployment, by asking the deployment rather than the merge's own
  CI run, whose deploy may have been skipped for a newer one.
- **MCP clients can tell their tool list is out of date.** The `initialize`
  handshake reports `serverInfo.version` with the build commit as metadata
  (`0.6.0+41ee650a2417`), `stratum_whoami`'s description names the commit its
  tool list came from, and an unknown or missing argument error suggests
  reconnecting, since a client keeps the tool list it fetched when it
  connected.

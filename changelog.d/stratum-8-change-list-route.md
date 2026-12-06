### Fixed
- **Listing a project's changes works again, over MCP, the CLI and the API.** `stratum_list_changes`
  and `stratum change list` failed for every namespaced project with
  `Project '@ns/slug/changes' not found`: they sent the project as one encoded path segment, and the
  project route answered the request, reading the slug as `changes`. Changes are now listed and
  opened at `/api/projects/{namespace}/{slug}/changes`, like every other project route, and the
  MCP tools and the CLI use it. The older one-segment `/api/projects/{name}/changes` keeps working.

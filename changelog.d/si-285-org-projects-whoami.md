### Changed
- **`GET /api/projects` and `stratum_list_projects` list your organizations' projects too.** Alongside your own namespace you now get the projects of every organization you belong to and can read; an organization whose IP allowlist or second-factor rule refuses the request is left out. An agent (an agent token or a connection bound to an agent) gets its owner's list, never more than the owner could open, where it used to get an empty list. A token bound to one project or organization still lists only that. A new optional `namespace` filter (like `@acme`) lists one namespace.

### Added
- **`stratum_whoami` and `GET /api/users/me` return `orgs`**, the organizations you (or the agent's owner) belong to, each with its `slug` and your `role`, so an agent can find its team's projects.

### Fixed
- **Creating a workspace with a name already in use answers `409 WORKSPACE_NAME_TAKEN`.** Workspace names share one namespace across projects, and a name used by another project's workspace used to fail with an internal error. A storage failure now answers `502 ARTIFACTS_ERROR` instead of a `500`.

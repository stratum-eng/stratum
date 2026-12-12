### Added
- **`stratum_delete_workspace`.** Agents and people can delete a workspace and its git repository over MCP (and `DELETE /api/workspaces/{namespace}/{slug}/workspaces/{name}`) once no change from it is open. Writers of the workspace only; deleting one that is already gone answers `deleted: false` instead of an error; each delete is recorded in the audit log as `workspace.deleted` (SI-154).

### Changed
- **A workspace with an open change can no longer be deleted.** `stratum workspace delete` and `DELETE /api/workspaces/{name}` are refused with `WORKSPACE_HAS_OPEN_CHANGE` while any change from the workspace is not merged, rejected or reverted, and a repository that cannot be deleted keeps its workspace instead of leaving it behind with no record (SI-154).

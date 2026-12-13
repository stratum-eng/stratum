### Fixed
- **Deleting a project or a workspace deletes its staged trees.** On instances that enable the fast merge path (`REPO_DO_ENABLED`), the copies of each workspace's staged tree in the `REPO_OBJECTS` bucket are now deleted with their project or workspace, including by the daily sweep of expired workspaces. Before, only a merge or the bucket's lifecycle rule removed them (SI-186).

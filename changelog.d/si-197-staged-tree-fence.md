### Fixed
- **A commit saved while its workspace or project is being deleted no longer leaves a staged tree behind.** After writing its staged trees, a commit now checks for a delete that started meanwhile and removes what it wrote, from the `REPO_OBJECTS` bucket and the merge hot index. Deleting a workspace also clears its tree from the hot index (SI-197).

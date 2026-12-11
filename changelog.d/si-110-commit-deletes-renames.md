### Added
- **Commits can delete and rename files.** The workspace commit API and the `stratum_commit` MCP tool take `delete` (paths to remove) and `rename` (old path to new path) beside `files`, all applied in one commit. A rename keeps the file's exact bytes and mode, so it works for binary and executable files. A path named twice, a missing source, an existing target, and anything inside `.git` are refused with nothing committed. Deleting protected configuration is gated exactly like editing it. `stratum commit` in the CLI now sends staged deletions and renames too, so agents and people can land a change that removes files without a git push.

### Security
- **Commit paths inside `.git` are refused.** A commit runs in a clone, and a path such as `.git/config` named the clone's own metadata rather than a file in the tree. The commit API now refuses any path with a `.git` segment, in any case, for writes as well as deletes and renames.

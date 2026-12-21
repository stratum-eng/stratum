### Fixed
- **A pull request merged on GitHub is now recorded like a merge in Stratum.**
  When a promoted change's pull request merges on GitHub, Stratum emits one
  `change.merged` event with GitHub's merge commit (and `"via": "github"`), so
  the project's activity shows the merge and issues linked to the change close,
  as `docs/user-guide/issues.md` describes. A pull request closed without
  merging emits one `change.rejected`. A replayed webhook, or a later check of
  the pull request, emits nothing more.

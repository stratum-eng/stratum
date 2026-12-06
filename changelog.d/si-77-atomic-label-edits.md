### Added
- **Add and remove issue labels without replacing the set.** `PATCH
  /api/projects/{namespace}/{slug}/issues/{number}` takes `addLabels` and
  `removeLabels`, applied in one atomic write, so two clients editing different
  labels on one issue no longer overwrite each other. The `stratum_update_issue`
  MCP tool's `add_labels` and `remove_labels` now use them instead of reading the
  labels and writing them back, and a padded name such as `" ui "` now removes
  the stored `ui` label, as it would when setting labels.

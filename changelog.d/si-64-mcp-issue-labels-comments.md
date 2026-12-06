### Added
- **Issue labels and comments over MCP.** `stratum_update_issue` takes
  `labels` (the whole set; `[]` clears it) or `add_labels` and `remove_labels`
  (change only the labels named), and `stratum_list_issues` filters by one
  `label`. Three new tools: `stratum_get_issue` reads one issue with its labels,
  `stratum_comment_issue` adds a comment (agent tokens may comment), and
  `stratum_list_issue_comments` lists the thread. The REST API already had all
  of this; MCP clients could not reach it. Changing labels still needs write
  access and a user credential, as editing an issue always has.

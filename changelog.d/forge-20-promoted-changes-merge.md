### Fixed
- **A promoted change now becomes `merged` when its pull request merges on GitHub.** The webhook
  looked a change up by the project's id in a field that holds the project's name for every change
  opened through the API or MCP, so their merges, closes, draft changes and requested changes from
  GitHub were all dropped, and those changes stayed `promoted` with an open pull request. The
  lookup now uses the project's id, and Stratum also asks GitHub about promoted changes after each
  sync and when one is viewed, so changes already stuck are brought up to date by the next sync.
  A merged change takes GitHub's merge time.

### Added
- **Conditional issue edits.** `PATCH .../issues/{number}` and `stratum_update_issue`
  take the issue's `updatedAt` as you read it (`ifUpdatedAt` / `if_updated_at`) and
  write only if nobody changed the issue since; otherwise they answer `409
  ISSUE_CHANGED` with the current issue and write nothing.

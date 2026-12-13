### Changed
- **Expired sessions and old diagnostic rows are deleted.** The daily housekeeping cron now removes sessions one to two days after they expire, delivered or failed events after 90 days, webhook delivery logs after 30 days, and import failures, import metrics and sync history after 90 days. Each run deletes at most 5,000 rows per table. Until now none of these tables was ever trimmed.

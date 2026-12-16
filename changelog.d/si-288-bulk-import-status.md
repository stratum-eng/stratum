### Changed
- **Bulk import can target an organization.** `POST /api/bulk-import` takes a repository's `namespace` as an org (`@acme`) where you have write access, the same rule as a single import, and the project is owned by the org. An entry for a namespace you can't import into fails on its own, saying which namespaces you can use; the rest of the batch goes ahead.

### Fixed
- **Bulk import status no longer goes missing.** A job's status was kept in one server's memory, so `GET /api/bulk-import/{id}` could answer 404 for a job that was still running, and the list showed only some jobs. It is now stored for seven days and reads the same from every server. The create answer says `processing`, as the job does. Another user's job answers 404 rather than 403.

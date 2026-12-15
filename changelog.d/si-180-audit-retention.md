### Added

- Audit log retention: an operator can set `AUDIT_LOG_RETENTION_DAYS` (90 to 36,500 days) to have the daily housekeeping delete older audit entries. Unset, every entry is kept as before, and the database refuses to delete anything from the last 90 days (SI-180).

### Changed

- Deleting an account now also removes the address and request path from its refused-request entries under an org's IP allowlist (`org.ip_access_denied`), and from its agents' (SI-180).

### Changed
- **GitHub webhook deliveries over 5 MB are refused.** `POST /api/webhooks/github` now answers `413` (`PAYLOAD_TOO_LARGE`) to a body over 5 MB, before checking its signature, instead of reading any size of body. GitHub's own deliveries for the events Stratum handles are far smaller. A signature header without the `sha256=` prefix GitHub always sends is now refused with `401`.

### Fixed
- **A GitHub webhook delivery that failed can be redelivered.** A delivery whose processing failed was still recorded as seen, so redelivering it from GitHub was skipped as a duplicate for a day. It now runs again. A delivery whose body is not JSON no longer uses up its delivery id either.

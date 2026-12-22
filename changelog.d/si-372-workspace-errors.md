### Fixed
- **A commit that fails on Stratum's side now says so.** When the workspace's
  repository fails the clone or the push during a commit, the answer is `502
  ARTIFACTS_ERROR` with the same message, instead of a `400` that read as "your
  request was wrong", so an agent knows to send it again. Bad diffs, patches
  that don't apply and a stale base are still refused as before.
- **A workspace that could not be recorded no longer leaves its repository
  behind.** Creating a workspace whose record could not be written answered
  `500` but kept the repository it had just made; that repository is now
  deleted again once the record is confirmed missing. If the delete fails, or
  the record cannot be checked, the repository is kept and logged for an
  operator.

### Added
- **Workspace answers carry a request id.** Every answer from the workspace
  endpoints has an `X-Request-Id` header, refusals from sign-in and rate
  limiting included, and a `5xx` body has a `requestId`
  field with the same id, which is logged with the failure. The `500` message
  is unchanged.

### Fixed
- **A failed pull request import on our side answers with the fixed 500 message.** `POST /api/changes/{id}/import` sent the inner failure's own text (which could name internal storage addresses) when it answered 500. It now sends "Internal error" with the error's code, like every other 500, and logs the detail.
- **The errors page lists the codes from storage, GitHub and file reads that reach API callers**, such as `ARTIFACTS_TREE_TOO_LARGE`, `PR_NOT_FOUND`, `GITHUB_RATE_LIMITED` and `FS_ERROR`.

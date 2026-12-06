### Added
- **Imports are checked against the repository size limits before they start.**
  Stratum asks the provider's API how big the repository is and, on GitHub, how
  big each file on the branch is, and compares that with what Cloudflare
  Artifacts holds: 1 GB per repository and 32 MiB per file. A repository over a
  limit is refused before anything is created, with what is too big and what to
  do (the API answers `422` with `code: "IMPORT_TOO_LARGE"`); one that might not
  fit shows why, and the new-project form offers **Import anyway**. Successful
  import responses carry the result as `sizeCheck`. When the provider can't be
  asked, the import goes ahead as before.

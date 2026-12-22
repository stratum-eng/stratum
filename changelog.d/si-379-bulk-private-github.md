### Added
- **Bulk import takes private GitHub repositories.** Each repository in a bulk
  import is checked the way a single import checks it: a private GitHub
  repository is imported through the Stratum GitHub App when an installation
  linked to the project's owner covers it. One that no linked installation
  covers, or one asked to be public, fails on its own with the same message as
  a single import, and the rest of the batch goes ahead.

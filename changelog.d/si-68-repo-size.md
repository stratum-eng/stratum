### Added
- **Project settings show how big the repository is.** The General card shows the repository's size against its storage limit (1 GB, or 10 GB for a project created before 2026-09-29), with a bar under it, and says when it was measured. From 80% it says the repository is nearly full, and at the limit that pushes and imports are refused. The nightly backup measures it from its full copy of the history.

### Fixed
- **A file too large for storage to read shows as too large, not as an error.** A file over 32 MiB that Stratum's storage refuses to read now shows on the file page as too large to display, and its raw link answers 413, instead of an error or "try again". Stratum no longer clones the repository to retry such a read.

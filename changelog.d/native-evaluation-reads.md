### Fixed
- **Evaluations no longer run out of memory cloning the repository.** A change's
  diff is now built from Artifacts' native reads (only the commits, directories
  and files that differ) instead of two clones, which pushed larger repositories
  past the Worker's 128 MB limit and left evaluations stuck. The clone path stays
  as a fallback when a native read fails, and the diff is the same either way.

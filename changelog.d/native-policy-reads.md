### Fixed
- **Evaluations read the project's policy files without cloning.** The policy and
  CI files are read through Artifacts' native reads, all at one commit, instead
  of two clones per evaluation; a check rerun builds its diff natively too. The
  clone path stays as a fallback.

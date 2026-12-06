### Fixed
- **Merges and conflict resolutions no longer clone the repository to read its policy.** Both
  now read `.stratum/policy.yaml`, the CI config and `stratum.config.json` through Artifacts'
  native reads, all at one commit, as evaluations and check reruns already did, and clone only
  when the native read fails.
- **Creating a workspace, forking one for a gated push, and restoring a repository from a backup
  now release the Artifacts handles they use**, so these paths no longer leave "RPC stub was not
  disposed" warnings in the Worker's logs. A test now fails if new code fetches an Artifacts repo
  without releasing it.

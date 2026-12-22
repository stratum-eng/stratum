### Changed
- **Branch and tag lists read refs straight from Artifacts.** Listing branches and
  tags, resolving `?ref=`, creating and deleting a branch, the GitHub mirror, the
  break-glass resync, the deploy-lag and workspace-cleanup checks and the restore
  check now read a repository's refs with the Artifacts binding's `listRefs` instead
  of a git ref handshake, so those reads no longer mint a repository token. Branch
  create and delete mint one token, for their push. Where `listRefs` is not available
  (an older runtime, the local simulator, a self-hosted git remote) the handshake is
  used as before.

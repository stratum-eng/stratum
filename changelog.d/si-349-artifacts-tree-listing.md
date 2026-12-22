### Changed
- **Whole-tree reads list the tree in one pass instead of folder by folder.** The
  repository page and file list, the repository snapshot, the import's submodule
  check and the deploy tree now read a commit's tree with the Artifacts binding's
  recursive listing, about one read per 1,000 entries, where they used one read per
  folder. Where the listing is not available (an older runtime, the local simulator)
  or cannot serve a tree in full, the folder-by-folder read is used as before.
- **A repository too large to list is no longer cloned.** A repository with more than
  200,000 files and folders used to be read by a full clone once it passed 500
  folders. It is now refused: `GET .../files` answers `413 ARTIFACTS_TREE_TOO_LARGE`,
  the repository page shows its file list as unavailable, and the snapshot is left as
  it was. A deploy refuses a file over the per-file limit by its listed size, before
  reading it.

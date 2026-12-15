### Changed

- A workspace commit sent as a bundle or a git diff no longer checks out the workspace's files first. The bundle only adds objects and moves a ref, and the diff is staged against an index written straight from the head tree, so a large repository no longer holds every file's contents in memory a second time during these commits (SI-45).

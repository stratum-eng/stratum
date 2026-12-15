### Changed

- Creating a branch from a full commit sha no longer clones the default branch's history when the commit is within the last 5,000 commits of its first-parent history: the commit is found with a read of the repository and only the ref is pushed. A commit further back, or reachable only through a merge, is still checked against the full history (SI-211).

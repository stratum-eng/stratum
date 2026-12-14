### Changed

- Creating a branch from the default branch or from another branch, and deleting a branch, no longer clone the repository. The request sends only the ref update, so it is faster and lighter on large repositories. Creating a branch from a raw commit sha still clones the default branch's history to check the commit. A branch that appears while a create is in flight is now reported as already existing instead of being moved forward.

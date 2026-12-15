### Fixed
- **A bundle's prerequisites must be the workspace head or in its history.** A bundle that names a prerequisite commit the clone holds but the workspace head does not build on is now refused, with the commit named and the `git bundle create <file> <head>..HEAD` command to rebuild it on the head.

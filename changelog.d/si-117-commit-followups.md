### Fixed
- **An empty commit is refused before any git work.** The REST commit endpoint now answers 400 when `files`, `patch`, `delete`, `rename` and `mode` hold no entry between them, as the MCP tool already did, instead of cloning the workspace for nothing. The OpenAPI schema says the same.
- **`stratum commit` handles a file named `__proto__`.** The CLI kept staged paths in plain objects, so a file with that exact name was dropped from the commit and from the landed check. Path maps now have no prototype.

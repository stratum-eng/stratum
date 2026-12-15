### Changed
- **The MCP guide says how to land a large generated file.** A regenerated lockfile
  whose diff is too big to send through a tool call usually fits as a git bundle sent
  in parts with `stratum_commit_part`: the bundle holds the file as a compressed delta
  against the workspace's copy, often a tenth of the diff's size.

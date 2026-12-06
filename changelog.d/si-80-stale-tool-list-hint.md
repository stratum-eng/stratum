### Changed
- **MCP errors point at a stale tool list.** An MCP client keeps the tool list it
  got when it connected, so a session that connected before a deploy misses new
  tools and arguments. "Invalid arguments" and "Unknown tool" errors now say that
  the list may be out of date and to reconnect the Stratum MCP server before
  deciding something can't be done.

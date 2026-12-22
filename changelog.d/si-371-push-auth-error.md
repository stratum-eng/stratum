### Fixed
- **A conflict resolution refused for its credentials now says so.** When the project
  repository refuses the resolution's push with HTTP 401 or 403, the request now fails with
  a 401 auth error instead of a generic 502 upstream failure. A failure whose text merely
  mentions "401" or "forbidden" (for example a file of that name that could not be staged)
  is no longer misreported as an expired token.

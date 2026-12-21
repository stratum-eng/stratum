### Fixed
- **Reading a promoted change through the API now notices a merge on GitHub.**
  `GET /api/changes/{id}` (and `stratum_get_change`) checks the pull request in
  the background, at most once a minute per change, as the change page already
  did. If GitHub's webhook was lost, an agent polling the change sees `merged`
  on its next read instead of `promoted` until the project's next sync.

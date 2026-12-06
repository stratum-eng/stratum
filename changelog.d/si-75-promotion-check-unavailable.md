### Fixed
- **A promotion that briefly can't be checked now says "try again", not "a person
  has to promote it".** Before an agent or API connection promotes a change,
  Stratum compares its `.github/` with the project's and with GitHub's. When one
  of those reads failed for a moment, the agent was told a person must promote
  the change, though promoting again a minute later worked. Stratum now retries
  those reads within the request, and if they still fail answers `503
  PROMOTION_CHECK_UNAVAILABLE` with a `Retry-After`. A GitHub rate limit is
  answered at once with GitHub's own wait. Real refusals are unchanged.

### Added
- **Organizations can cap how long API tokens may live.** An org admin can set a
  maximum API token lifetime of 30, 90 or 365 days on the org's Settings page or
  with `PUT /api/orgs/{slug}/security` (`maxTokenLifetimeDays`). A token limited
  to the org or one of its projects can't then be created without an expiry
  within the limit. Existing tokens are not deleted: a token that breaks the
  limit is refused on the org's projects (API, MCP and git) with
  `TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT` and keeps working everywhere else, and the
  Settings page shows how many such tokens members hold. Changes are audited and
  listed on the org's Activity page. MCP connections and CLI sign-ins are not
  affected.

### Added
- **Organization default policy.** An org admin can set one default policy for
  the organization, and every project of the org whose repository has no
  `.stratum/policy.yaml` (or `stratum.config.json`) on its default branch is
  evaluated with it. A repository's own policy file always wins entirely; the
  two are never merged. Projects in a personal namespace are unchanged. Set it
  on the org's new **Settings** page (`/orgs/{slug}/settings`), with
  `PUT /api/orgs/{slug}/default-policy` (and `GET` and `DELETE`), or with the
  MCP tool `stratum_set_org_default_policy`. Org admins only, and never an
  agent credential. The YAML is checked with the same rules and limits as a
  repository's policy file before it is saved, and an invalid one, or one that
  declares `deploys`, is refused with nothing stored. Every set, change and
  removal is written to the org's audit log (`org.default_policy_changed`,
  without the policy text) and listed on the org's activity page. A change's
  verdict, the project's **Gates on this project** card and the policy check
  (`POST .../policy/check` and `stratum_check_policy`) now say which policy
  applies: "This repository's policy file", "Your organization's default
  policy" or "No policy". The quick start now sets up the organization first,
  then one default policy.

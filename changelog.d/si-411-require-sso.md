### Security
- **Organizations can require single sign-on for their verified email domains.**
  An org admin can turn on "Require single sign-on" on the organization's
  settings page, or set `requireSsoForVerifiedDomains` with
  `PUT /api/orgs/{slug}/security`, once the org's OIDC connection is enabled and
  its domains are verified. Then signing in by email link, GitHub or Google is
  refused for addresses on those domains, new accounts on them can only be made
  through SSO, and their existing browser sessions end the next time they are
  used. Accounts on other domains, API tokens, agent tokens and connected apps
  are not affected, and tokens already issued are not revoked. The
  organization's owner can still sign in by email link if the identity provider
  is down; each such sign-in is recorded in the audit log and emailed to the
  owner and every other admin, asks for the owner's passkey if they have one,
  and lasts at most 12 hours without refresh. Changes to the setting are audited
  and shown on the organization's activity page. Disabling, deleting or
  re-domaining the SSO connection, or any other change to it after the setting
  was turned on, turns the requirement off and records why.

### Added
- **Security emails.** Stratum now emails an account's own address whenever an
  API token is created or the account API key is replaced, an application or
  agent is connected over OAuth (such as an MCP client), a passkey is added or
  removed, two-factor sign-in is turned off by removing the last passkey, or
  recovery codes are regenerated. Each email says what happened, when (UTC),
  and the country and browser family it came from when known, and links to the
  page where it can be revoked. It never contains a token, a code, a secret or
  an IP address. These emails are sent for every account and cannot be turned
  off. At most one of each kind goes out per account every 10 minutes, and the
  next one says how many more happened in between. A failed send never stops
  the action. The list is on **Settings → Security** and in the trust guide.

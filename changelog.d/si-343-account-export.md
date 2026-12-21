### Added
- **Download your data.** **Settings → Privacy → Download your data** gives you one
  JSON file with what Stratum holds about your account: your profile, sign-in
  sessions and passkeys, the names, scopes and dates of your tokens and connected
  applications, your organizations and teams, the projects you own, the changes and
  issues you opened, your marks on AI review findings and the audit entries for what
  you did. It never contains a token, password hash, key or secret. Each section holds
  the newest 5,000 entries and says when it was cut. Once an hour, from a signed-in
  browser only; the same file is at `GET /api/me/export`.

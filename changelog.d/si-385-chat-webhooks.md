### Added
- **Project webhooks post readable messages to Slack and Discord.** Point a
  webhook at a Slack (`https://hooks.slack.com/services/...`) or Discord
  (`https://discord.com/api/webhooks/...`) incoming webhook and Stratum sends a
  short line with a link to the change when a change is opened, passes or is
  blocked by evaluation, or merges, instead of its JSON. Other events are not
  sent to those addresses. Messages hold names and links only, never code or
  findings, and can't mention a channel. The Webhooks page shows each
  webhook's format. Every other webhook gets exactly the JSON it did before.

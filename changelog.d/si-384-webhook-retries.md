### Added
- **Project webhooks retry a failed delivery, and pause a webhook that keeps
  failing.** A delivery that fails with a network error, the 10-second timeout,
  or a `5xx`, `408` or `429` answer is tried again for that webhook alone after
  about 1 minute, 5 minutes, 30 minutes and 2 hours (5 attempts in all). Other
  `4xx` answers are not retried. Every attempt is signed with the webhook's
  current secret, keeps the same `X-Stratum-Delivery-Event` id so receivers can
  drop repeats, and carries a new `X-Stratum-Delivery-Attempt` header. Each
  attempt is its own row in the delivery log, with its attempt number (the new
  `attempt` field in the deliveries API). After 20 events in a row fail to reach
  a webhook, Stratum turns it off, records a `webhook.paused` audit entry, and
  the Webhooks page shows "Paused after repeated failures" with a **Resume**
  button (`POST /api/projects/{namespace}/{slug}/webhooks/{id}/resume`). The
  webhook's creator gets one email about it when they have change emails turned
  on.

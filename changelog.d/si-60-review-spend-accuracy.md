### Added
- **Review prices are configuration.** `REVIEW_MODEL_PRICES` sets what the AI review
  budgets charge per model, as JSON in dollars per million tokens, over a built-in
  table of Workers AI list prices; `*` prices any model not listed. A price change or
  a new model no longer needs a release.
- **AI review through your AI Gateway.** With `REVIEW_AI_GATEWAY_ID`, platform-paid
  review calls go through that gateway, tagged with the project, so Cloudflare logs
  and prices them and a gateway spend policy can cap them.
- **Daily reconciliation of review spend.** With the gateway, `CLOUDFLARE_ACCOUNT_ID`
  and a `REVIEW_RECONCILE_API_TOKEN` (Account Analytics Read), a 06:00 UTC job compares
  yesterday's recorded review spend with the gateway's cost and raises an operational
  alert past `REVIEW_RECONCILE_DRIFT_PERCENT` (default 10%).

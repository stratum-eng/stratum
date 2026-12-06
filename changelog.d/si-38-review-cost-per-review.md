### Added
- **What each AI review cost.** The change page shows the tokens and dollars each
  AI review spent, under its verdict, and the change's total for AI review under
  Resource usage. The figure is what the review budgets were charged, cached input
  at its cheaper rate, and the API returns it per evaluation run as `llmTokens` and
  `usdMicros`. A review on a project's own provider key shows tokens only.
  `npm run eval:review` now prices every model the budgets price and reports the
  median dollars per review alongside the mean. (SI-38)

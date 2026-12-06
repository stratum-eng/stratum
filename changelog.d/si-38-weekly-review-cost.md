### Added
- **A weekly report of what AI review costs per review.** Every Monday the
  instance posts last week's figures for platform-paid AI review as a comment on
  a standing "Weekly AI review cost" issue in `OPS_ALERT_PROJECT`, and mails
  them to `OPS_ALERT_EMAIL`: the median per review against the $0.06 target, the
  mean, the 90th percentile and the total, overall and per model. Reviews that
  needed no model call are counted separately. Each evaluation run now records
  the model its AI review called, returned by the API as `llmModel`. (SI-38)

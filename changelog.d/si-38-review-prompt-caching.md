### Changed
- **AI review reuses its prompt cache.** Review calls carry one Workers AI
  session-affinity id per project, so the system prompt and policy that start every
  review of a project can come from the prompt cache instead of being processed again.
  Review budgets price that cached input at the model's cached rate where Cloudflare
  publishes one (`cachedInput` in `REVIEW_MODEL_PRICES`). (SI-38)

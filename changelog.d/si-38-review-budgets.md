### Added
- **Dollar budgets for AI review the instance pays for.** Platform-paid `llm` gate
  calls are priced at Workers AI's list price for the model and capped at $300 a
  month across the instance and $2 a day per project (`REVIEW_BUDGET_MONTHLY_USD`,
  `REVIEW_BUDGET_PROJECT_DAILY_USD`; `off` switches one off). A review that would
  cross a budget is not run and fails its gate with a reason asking for a person,
  so it never passes silently. Review on a project's own provider key is never
  counted. Crossing 50% (`REVIEW_BUDGET_ALERT_PERCENT`) and 100% of the monthly
  budget raises an operational alert; `REVIEW_BUDGET_EXEMPT_NAMESPACES` exempts the
  operator's own namespaces from the daily cap.

### Fixed
- **Usage now shows spend recorded against your organizations.** Work in an
  organization's namespace is recorded against the organization, so `/settings/usage`,
  `GET /api/users/me/usage` and `stratum_get_usage` showed zero to someone who works
  only in org projects. They now list each organization's totals for the period
  under `organizations`.

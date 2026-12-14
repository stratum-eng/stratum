### Added

- `CI_EXECUTOR_MONTHLY_MINUTES` caps each project's first-party CI minutes per calendar month (UTC), counted from its steps' run times, each step in the month it started. Past it, a new job is not sent and its checks are `errored` with the minutes used, the limit and the date it resets. `CI_EXECUTOR_MINUTES_EXEMPT_PROJECTS` lists projects it does not apply to. Unset, there is no limit.

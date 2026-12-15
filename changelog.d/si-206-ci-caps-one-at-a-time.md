### Fixed
- **First-party CI caps decide jobs one at a time.** With `CI_EXECUTOR_MONTHLY_MINUTES`
  or `CI_EXECUTOR_MONTHLY_USD` set, two CI jobs dispatched at the same moment were
  each judged against counts the other wasn't settled in, so both could be refused
  though there was room for one. A job now waits to be admitted, counts toward
  neither cap until it is, and is admitted in one database write that counts
  again, so jobs decided together are let through as they would be one after the
  other. A job superseded after it started also keeps its remaining time counted
  until its deadline, since its container may run on if the executor's cancel
  doesn't reach it.

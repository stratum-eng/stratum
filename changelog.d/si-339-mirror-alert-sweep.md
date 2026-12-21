### Fixed
- **Push-mirror alerts no longer stay open after the mirror recovers or goes
  away.** A five-minute sweep closes a push-mirror or mirror-lag alert in
  `OPS_ALERT_PROJECT` once its mirror is removed, disabled, or healthy with
  GitHub on Stratum's head. Before, an alert stayed open when its close failed
  while the mirror was disabled, when a push already under way raised it after
  the mirror was disabled, or when the push that raised it could not record
  that it was open. Alerts for a mirror that is still failed, diverged,
  retrying or behind stay open.

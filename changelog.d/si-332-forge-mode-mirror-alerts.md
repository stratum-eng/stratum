### Added
- **Ops alerts when a push mirror stops.** When a project's push mirror gives up
  or finds that GitHub has commits the project does not, Stratum now raises an
  operational alert (`OPS_ALERT_PROJECT`) with the repository, the reason and
  what to do next, and closes it after the next successful push. In forge mode
  every deploy starts from that push, so a stopped mirror is a stopped deploy.
- **"GitHub is behind Stratum" alert.** With `DEPLOY_LAG_PROJECT` set and a push
  mirror on that project, the five-minute deploy-lag check also compares
  Stratum's default branch with the commit the mirror last pushed, and raises an
  alert when GitHub has trailed for longer than `DEPLOY_LAG_MINUTES`.

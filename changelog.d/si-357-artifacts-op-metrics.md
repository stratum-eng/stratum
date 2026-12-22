### Added
- **Stratum counts its own Artifacts operations by kind.** Each call to the
  Artifacts binding (repository create, import and delete, fork, token mint
  and revoke, content reads, `log`, `listRefs`, tree listings) and each clone, fetch or push
  to an Artifacts remote writes one data point to the `ANALYTICS` dataset, with
  only its kind, whether it succeeded, its billed weight and the environment.
  The daily evaluation health check logs the last 24 hours under the heading
  "Artifacts operations (last 24 hours)": calls per kind, billed operations,
  and a 30-day cost projection with the pricing it assumes (10,000 operations
  included a month, then $0.15 per 1,000; reads of files, trees, commits and
  logs count 1/100, token create and revoke 1/5, `listRefs` 0, everything else
  1). It is a report, never an alert. Without `ANALYTICS` bound nothing is
  counted; without `CLOUDFLARE_ACCOUNT_ID`, `REVIEW_RECONCILE_API_TOKEN` or
  `STRATUM_ENVIRONMENT` the section says it was skipped and names what is
  unset.

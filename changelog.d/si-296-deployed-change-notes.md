### Added
- **Changes merged in Stratum say when they reached production.** With
  `DEPLOY_LAG_PROJECT` set, the instance comments "Deployed to production in
  commit `abc1234`" on each change merged in Stratum once a build carrying its
  merge is running. A failed deploy or a rollback adds no comment, and a change
  is noted once.
  A storage error is retried on the next check rather than skipping a change.

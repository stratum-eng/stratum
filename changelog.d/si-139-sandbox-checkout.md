### Changed
- **The sandbox evaluator and the post-merge check fetch their code inside the sandbox.** Both
  now check the pinned commit out with git inside the Cloudflare Sandbox, using a short-lived
  read-only token that is deleted before any project command runs, instead of Stratum reading
  the whole repository and copying it in file by file. Large repositories and binary files no
  longer pass through Stratum. The post-merge check now judges the merge commit itself rather
  than the branch tip, skips rather than reverts when that commit cannot be checked out, and is
  handed no token that can push. Both still need the `SANDBOX` binding, which is off by default.

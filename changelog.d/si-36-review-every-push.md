### Changed
- **Re-evaluating a change reviews only its new commits.** Each finished AI review now records
  the commit it read the change up to. A follow-up push is reviewed as the diff since then, and
  the findings the last review left open are re-checked against it: a fixed finding is dropped
  (and its inline comment resolved), an unfixed one is listed again, and one that failed the last
  review keeps the change failing. The reviewer's reason says how far the change has been
  reviewed, on the change page, in the API and in the pull request summary, and says which
  commits were not reviewed when a review did not finish. A rebase, a merge from the default
  branch or a re-run on the same commit is still reviewed in full. Follow-up reviews are
  smaller, so they cost less against the AI review budgets.

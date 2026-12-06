### Added
- **Turn the AI review's inline pull request comments off per project.** Set
  `inlineComments: false` in the `review:` block of `.stratum/policy.yaml` (or
  `stratum.config.json`) and Stratum stops posting the review's findings as inline comments on
  the GitHub pull request; the verdict comment and the `stratum/evaluation` status are posted as
  before. The setting is read from the base branch and stored with each evaluation, so a pull
  request opened on promotion follows the policy its verdict was reached under. Adds migration
  `092_eval_run_inline_review.sql`.

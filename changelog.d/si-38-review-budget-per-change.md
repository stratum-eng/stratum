### Added
- **A per-review AI budget for a project.** `review.budgetUsd` in
  `.stratum/policy.yaml` caps what one AI review of a change may spend, in
  dollars. Before each call to the model, the review's spend so far plus the
  most that call could cost must fit; a call that would not fit is not made,
  and the review fails closed asking for a person, with a reason that names the
  budget. It applies on top of the instance's daily and monthly budgets, to AI
  review the instance pays for. (SI-38)

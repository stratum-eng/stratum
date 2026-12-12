### Changed
- **A catch-up merge no longer starts a full AI review.** After the default branch is merged into a workspace, a follow-up review reads only the files the change itself touches and re-checks the earlier findings; a merge that brought nothing of the change's own carries the earlier findings forward without a review (SI-145).
- **Follow-up reviews keep only what is new.** A finding that repeats an earlier one, or a minor or nit finding on lines the new commits did not change, is dropped. Blocker and major findings are kept wherever they are.
- **Minor and nit findings open no thread.** They are listed under "Smaller points" in the review's text on the pull request instead of as inline comments; `review.inlineMinorFindings: true` keeps them inline.

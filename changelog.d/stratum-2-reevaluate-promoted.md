### Changed
- **A promoted change can be re-evaluated, so follow-up commits pass the gates before they reach
  its pull request.** Push the fix to the change's workspace, evaluate it again, and promote it
  again once it is accepted: the new revision goes to the same pull request. Before, a promoted
  change refused re-evaluation, and a fix could reach GitHub only by being pushed to the pull
  request's branch directly, past the gates. A verdict on commits the pull request does not carry
  yet updates its evaluation comment but sets no commit status on the pull request's head. An
  inline evaluation still does not overwrite a promotion that lands while it runs, including a
  re-promotion of the same revision, which changes now count in a new `promotionCount` field.
  Of two overlapping evaluations of one change, the one that started later now decides: an inline
  one is refused with `409 EVALUATION_SUPERSEDED`, and not posted to the pull request, once a
  later inline one has recorded its verdict or a queued run or sweep re-dispatch has started.
  The pull request's evaluation comment and commit status end on the verdict that stands, even
  when the two report at once, for queued evaluations as for inline ones. Approvals given for a
  revision or base that an overlapping evaluation pinned are dismissed when a verdict re-pins it. A superseded evaluation no longer dispatches checks that would end
  the checks of the evaluation that replaced it. The change page offers "Push to the pull request" only for a change
  with an evaluated revision on record.

### Changed
- **Change page actions run in place.** Promote, Push to the pull request, Mark ready for review,
  Run evaluations again, Merge, Reject, the review verdicts and Re-run on a check no longer leave
  the change page: the button shows progress, then the status, actions and reviews update where
  they are, with the result (and the pull request link after a promote) at the top of the card.
  A refusal shows its reason beside the buttons instead of on a separate page. With JavaScript
  off, the buttons post exactly as before.
- **Promote is the next step on a GitHub-linked project.** On the change page of a project whose
  main lives on GitHub, Promote is the one primary action of an accepted change; Approve and Merge
  are secondary, and a line says that Approve records a review here and does not open or approve
  the pull request. The change's author is told their approval doesn't count toward required
  approvals. The Changes list's "Waiting on you" hint now says agents can promote too, except a
  change to GitHub workflows or merge protection config.

### Fixed
- **Approving a change no longer takes Promote away.** An approved change whose gates passed can
  be promoted to GitHub like an accepted one; before, approving it moved it to a state the
  promote step refused.
- **Approving a change no longer moves its row in the Changes list.** Rows on the Open tab are
  ordered within each group by when the change was opened, not by its latest activity.

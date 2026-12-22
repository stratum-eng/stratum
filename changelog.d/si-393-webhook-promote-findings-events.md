### Added
- **Project webhooks hear about promotions and posted review findings.** Two
  new events: `change.promoted`, with the pull request's number and link, when
  a change is linked to a new pull request on GitHub (pushing a new revision to
  the pull request it already has does not send it again), and
  `review.findings_posted`, with how many findings a review posted to the pull
  request, never their text. `change.evaluated` now names the gate that
  blocked a change in `blockingGate`, and the change events carry the change's
  `title`. Slack and Discord webhooks get a line for both new events, and their
  messages show the title and the blocking gate, escaped like every other name.
  The user guide and the API reference list every event's payload.

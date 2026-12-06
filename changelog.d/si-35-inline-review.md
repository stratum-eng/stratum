### Added
- **The AI review's findings appear inline on the pull request.** When a change has a pull
  request on GitHub, Stratum posts the review's findings as one pull request review, with each
  finding as a comment on the line it is about, so it can be replied to and resolved. The review
  comments and never requests changes; `stratum/evaluation` stays the gate. A finding is posted
  once across re-evaluations, threads whose finding a complete review no longer reports are
  resolved, and a finding on a line outside the pull request's diff is listed in the review's
  text. Finding text is posted as plain text, never as a committable suggestion.

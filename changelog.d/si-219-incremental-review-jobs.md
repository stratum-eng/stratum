### Changed
- **Background AI reviews are follow-ups too.** On an instance that runs AI reviews in the
  background (`ASYNC_REVIEW`), a review after a follow-up push now reads only the commits since
  the last review and re-checks its findings, as an inline review already did, including after a
  catch-up merge of the default branch. Before, every background review read the whole change.
- **Named review checks no longer force a full review.** A follow-up answers each check for the
  whole change: one whose new optional `paths` globs the new commits don't touch keeps its last
  answer, and any other is asked again from the new commits, told its last answer. A failed check
  no longer stops the next push from being reviewed as a follow-up.

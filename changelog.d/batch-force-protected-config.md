### Fixed
- **A batch merge with `force` skips a change that edits the merge-protection config.** It needs a human approval, which force does not give, as it already does for a single merge.

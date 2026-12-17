### Fixed
- **Lifting a merge freeze removes only the freeze that was read.** Each freeze
  now has its own id, so a freeze set again in the same millisecond as the one
  being lifted stays on.

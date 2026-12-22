### Fixed
- **Every part of a large AI review now carries line numbers.** Parts were
  packed to the call's window by the diff's own length, and the line numbers
  then pushed most of them over it, so they went out without numbers and the
  reviewer had to count lines to place a finding. Parts are now sized with the
  numbers included; only a single piece of a file that cannot fit numbered on
  its own is still sent without them.

### Changed
- **The AI review keeps docs in the part with their code.** A Markdown page,
  changelog entry or OpenAPI file goes in the same part as the code it names or
  shares path words with, when that leaves no file unread and takes no extra
  call, so a doc that disagrees with its code can be caught.

### Fixed
- **Review keeps line numbers on a single line too long for one review part.** When one diff line is longer than the review window (usually minified or generated code that is not skipped), every slice of it now opens with a continuation header giving that line's real start lines and repeats its `+`/`-` marker, so findings in any slice can still point at the right line.

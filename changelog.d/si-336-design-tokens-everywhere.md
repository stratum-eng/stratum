### Changed
- **Every page's styles now use the design tokens for color, font size and
  corner radius, and the site header no longer letter-spaces the Stratum name.**
  Small type in labels, help text and meta settles on the two shared sizes, and
  the brand is a little smaller. Error boxes on the import and sync pages take
  the shared danger colors, so they read a little redder; the import progress
  bar is a solid accent fill instead of a gradient; issue labels are neutral
  grey rather than yellow, since they carry no status. A test now fails if any
  stylesheet uses a raw color, font size or radius, or letter-spacing.

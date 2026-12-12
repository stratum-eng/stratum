### Changed
- **The branch menu lists the most recently committed branches first (SI-128).** Each branch tip's commit date is read once through the Artifacts binding and kept per project, so a page view costs one cache read, and only a tip it hasn't seen before costs a read (at most 20 per view). The branch on screen is always in the menu, and "View all branches" still lists the rest.

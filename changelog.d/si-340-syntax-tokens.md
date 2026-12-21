### Changed
- **Code highlighting in diffs has its own colours.** Keywords, numbers,
  strings and comments now use dedicated `syntax-*` design tokens instead of
  borrowing the danger, warning and accent colours, so a status colour change
  no longer recolours code. The colours are the ones the diff used before the
  design-token work (keyword `#f97583`, number `#f8c555`, string `#9ecbff`),
  each at least 5.9:1 on the diff background, added and removed lines included.

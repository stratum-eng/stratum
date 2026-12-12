### Changed
- **The unit tests now fail on a stale docs-site page or a misnumbered migration.**
  A guide or reference page under `website/src/content/docs/` that no longer matches
  its source in `docs/` fails `npm test` with the page, its source, and the command
  that regenerates it (`cd website && npm run sync:guides`); before, only the docs
  workflow noticed, after merge. A new migration that skips a number or reuses a
  retired one fails too, with the fix: take the number one past the newest file.

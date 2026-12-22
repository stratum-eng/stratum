### Added
- **`npm run eval:review -- --check`.** Before a recorded review eval run, it
  checks that the Cloudflare token is active, can read Workers AI and can see
  the AI Gateway the run uses, and that the model has a price. It uses
  Cloudflare's free read endpoints only, calls no model, prints one line per
  check, and exits 1 on any failure.

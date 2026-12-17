### Fixed
- **`POST /api/admin/metrics/bench` no longer fails for large payloads.** A `bytes` value
  above 65,536 made every request answer 500, because the random blob is filled in one
  call that cannot exceed that size. Larger values are now clamped to 65,536.

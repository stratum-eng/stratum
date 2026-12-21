### Changed
- **Tests run on Vitest 5** in the main project and the CI executor, with
  `@vitest/coverage-v8` 5 alongside. The coverage floors and the changed-lines
  check read the same coverage summary as before. The CLI and agent packages
  stay on Vitest 4 for now, because Vitest 5 needs Node 22.12 and those
  packages still support Node 20 and 18. The CI executor's `engines` floor is
  now Node 22.12.0, the oldest Vitest 5 runs on.

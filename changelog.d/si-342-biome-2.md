### Changed
- **Lint runs on Biome 2** in the main project, the CLI and the CI executor
  (Biome 1.9.4 to 2.6.11). The rule set is the same: every rule that failed
  lint under 1.9 still fails it, including the ones Biome 2 now leaves off or
  reports only as a warning, and the src/ rule that refuses Node built-ins
  (now `style/noRestrictedImports`) blocks the same imports with the same
  message. Lint checks the same files as before; Markdown, which Biome 2 can
  now format, stays out. One new Biome 2 rule is off in tests only:
  `noTemplateCurlyInString`, because the tests compare GitHub Actions
  expressions such as `${{ github.token }}` and source text on purpose. A new
  test fails if a Biome config's `$schema` names another major than the
  installed Biome, or a package asks for another major than the root.

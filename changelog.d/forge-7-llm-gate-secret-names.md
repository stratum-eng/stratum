### Fixed
- **The `llm` gate no longer fails a policy for naming a secret.** It was asked to look for
  leaked credentials and read a `secretRef` (the name of a project secret, as the docs say to
  write it) as a leak, which failed any policy wiring up a `webhook` or `checks` entry and, under
  `requireAll: true`, blocked the change. Leaked credentials are now left to the secret scan,
  which runs on every change and always blocks, and the reviewer is told that a secret's name is a
  reference, not a value. (Stratum issue #7)

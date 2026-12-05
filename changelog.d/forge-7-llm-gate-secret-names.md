### Fixed
- **The `llm` gate no longer fails a policy for naming a secret.** It was asked to look for
  leaked credentials and read a `secretRef` (the name of a project secret, as the docs say to
  write it) as a leak, which failed any policy wiring up a `webhook` or `checks` entry and, under
  `requireAll: true`, blocked the change. The reviewer is now told that a secret's name is a
  reference, not a value, and is asked about credentials written into the diff as values (a
  password, token or key, including one in a connection string). The secret scan still runs on
  every change and always blocks key material. (Stratum issue #7)

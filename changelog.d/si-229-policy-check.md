### Added

- Check a policy file before committing it: `stratum policy check <project> [file]`, the MCP tool `stratum_check_policy` and `POST /api/projects/{namespace}/{slug}/policy/check`. They run the merge gate's own rules and return each problem with its line and column, so a broken `.stratum/policy.yaml` no longer blocks every merge before anyone sees why (SI-229).

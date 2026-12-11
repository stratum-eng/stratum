### Added
- **Limit first-party CI to chosen projects.** A new `CI_EXECUTOR_PROJECTS` setting lists the projects (by `namespace/slug` or id) that may run jobs on the instance's CI executor. Other projects get their checks `errored` with a summary saying first-party CI is not enabled for them, and nothing is sent to the executor. Unset, every project may, as before.

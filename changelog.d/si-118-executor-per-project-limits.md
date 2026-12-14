### Added

- The CI executor limits each project's share: `CI_MAX_CONCURRENT_JOBS_PER_PROJECT` (default 1) caps the CI jobs one project runs at once, `CI_MAX_QUEUED_JOBS_PER_PROJECT` (default half of `CI_MAX_QUEUED_JOBS`) caps the ones it keeps waiting, and a freed slot goes to the project running the fewest jobs. A dispatch past its project's queue limit is refused. `CI_ALLOWED_PROJECTS` lets the executor refuse projects outside its own list (`403 PROJECT_NOT_ALLOWED`), as a second gate behind Stratum's `CI_EXECUTOR_PROJECTS`. Monthly minutes and spend limits per project are not built yet.

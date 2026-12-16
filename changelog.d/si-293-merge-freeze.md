### Added
- **A merge freeze for one project.** A project admin can freeze merges from the
  project's settings, or with `PUT /api/projects/{namespace}/{slug}/merge-freeze`,
  and give a reason. While merges are frozen, every merge into the project is
  refused with `409 MERGE_FROZEN`, for people and agents, forced or not, on the
  single and the batch merge paths alike. The change page says who froze merges
  and when in place of the Merge button, and `stratum_merge_change` returns the
  same message. Freezing and lifting are admin-only, need a signed-in session or
  a personal API token, and are recorded in the audit log as
  `project.merge_frozen` and `project.merge_unfrozen`.

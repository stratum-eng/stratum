-- Migration 117: import dependency updates from the mirror automatically (SI-120).
--
-- A per-mirror switch. When it is on, and pull requests are accepted, a pull
-- request that Dependabot or Renovate opens on the mirror is imported by
-- Stratum itself, without a maintainer, provided every check in
-- src/github/dependency-updates.ts passes. Only the import is automated: the
-- change is then evaluated, checked, reviewed and merged like any other.
--
-- Off by default, so an existing mirror does not start importing anything
-- because the instance was upgraded.
--
-- Additive only.

ALTER TABLE push_mirrors ADD COLUMN auto_import_dependency_updates INTEGER NOT NULL DEFAULT 0;

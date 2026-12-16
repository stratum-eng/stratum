-- SI-301: required checks filled from GitHub Actions, for a project in forge
-- mode (one with an enabled push mirror).
--
-- A `github_checks` entry in the base branch's policy names the checks and the
-- workflow files they may come from. When a change is evaluated, Stratum
-- pushes the evaluated revision to the mirror as `stratum/checks/<change id>`,
-- opens a draft pull request from it so `pull_request` workflows run, and
-- creates one `checks` row per declared name. Results come back from GitHub's
-- own API, read with the App's installation token, and only from a job of an
-- allowed workflow on exactly the pushed commit.
--
-- github_check_branches: one row per change that has, or had, such a branch.
--   head_sha: the commit last pushed to `branch`. A GitHub result counts only
--     for this commit, and only while the change's evaluated revision is it.
--   pr_number: the draft pull request opened from `branch`, once known.
--   workflows: JSON array of the workflow paths (`.github/workflows/<file>`)
--     the base policy allowed when the branch was pushed. The merge gate checks
--     each accepted result's path against the base policy again.
--   state: `active` while the change is open; `closed` once the pull request
--     was closed and the branch deleted (or cleanup gave up, see last_error).
--   cleanup_attempts, last_error: best-effort cleanup after a merge or reject.
--   generation: counts pushes to `branch`, from 1. A cleanup acts only on the
--     generation it selected, so a push that reactivates the branch while a
--     cleanup is running is never closed by it.
--   deadline_ms: the `deadlineMs` the policy's entry set at that push (NULL
--     for the default). A check re-run on GitHub gets the same deadline.
--
-- checks.source: NULL for every existing row (a project runner or the CI
--   executor); `github_actions` for a row filled from GitHub. Such a row has no
--   callback: `POST /api/checks/:id` refuses it whatever key signs the report.
-- checks.github_check_run_id: the GitHub check run (an Actions job: the two
--   share one id) whose result the row holds. A newer one replaces it.
-- checks.github_workflow_path: the workflow file that job ran from.
--
-- changes.touches_github_config: 1 when the evaluated diff edits `.github/`.
--   In forge mode such a change needs a human approval to merge, as one that
--   edits `.stratum/` does, because it ran its own workflows on the pull
--   request. NULL on rows evaluated before this migration, read as 0 until the
--   change is evaluated again.
--
-- Additive only: a new table and nullable columns, which code deployed before
-- this migration never reads.
CREATE TABLE IF NOT EXISTS github_check_branches (
  change_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  repo_owner TEXT NOT NULL,
  repo_name TEXT NOT NULL,
  branch TEXT NOT NULL,
  head_sha TEXT,
  pr_number INTEGER,
  workflows TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'closed')),
  cleanup_attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  generation INTEGER NOT NULL DEFAULT 1,
  deadline_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- The webhook's lookup: which open branch a GitHub commit belongs to.
CREATE INDEX IF NOT EXISTS idx_github_check_branches_sha
  ON github_check_branches (project_id, head_sha);

-- The sweep's lookup: branches still open.
CREATE INDEX IF NOT EXISTS idx_github_check_branches_state
  ON github_check_branches (state, updated_at);

ALTER TABLE checks ADD COLUMN source TEXT;
ALTER TABLE checks ADD COLUMN github_check_run_id INTEGER;
ALTER TABLE checks ADD COLUMN github_workflow_path TEXT;

ALTER TABLE changes ADD COLUMN touches_github_config INTEGER;

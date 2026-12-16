/**
 * Storage for the branches Stratum pushes to a project's GitHub mirror so its
 * GitHub Actions run on an unmerged change (SI-301, migration 115).
 *
 * One row per change. `headSha` is the commit last pushed: a GitHub result
 * counts only for it. `workflows` are the workflow files the base policy
 * allowed at that push.
 */
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";

/** Prefix of every branch this feature pushes; the change id follows. */
export const GITHUB_CHECKS_BRANCH_PREFIX = "stratum/checks/";

/** The branch a change's checks run from. */
export function githubChecksBranch(changeId: string): string {
  return `${GITHUB_CHECKS_BRANCH_PREFIX}${changeId}`;
}

export interface GitHubCheckBranch {
  changeId: string;
  projectId: string;
  repoOwner: string;
  repoName: string;
  branch: string;
  headSha?: string;
  prNumber?: number;
  workflows: string[];
  state: "active" | "closed";
  cleanupAttempts: number;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  change_id: string;
  project_id: string;
  repo_owner: string;
  repo_name: string;
  branch: string;
  head_sha: string | null;
  pr_number: number | null;
  workflows: string;
  state: string;
  cleanup_attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

/** A stored workflow list, or none when the column does not hold a list of strings. */
function parseWorkflows(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string")
      ? parsed
      : [];
  } catch {
    return [];
  }
}

function fromRow(row: Row): GitHubCheckBranch {
  return {
    changeId: row.change_id,
    projectId: row.project_id,
    repoOwner: row.repo_owner,
    repoName: row.repo_name,
    branch: row.branch,
    ...(row.head_sha !== null ? { headSha: row.head_sha } : {}),
    ...(row.pr_number !== null ? { prNumber: row.pr_number } : {}),
    workflows: parseWorkflows(row.workflows),
    state: row.state === "closed" ? "closed" : "active",
    cleanupAttempts: row.cleanup_attempts,
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Record that `headSha` was pushed to the change's branch. Creates the row, or
 * reopens and repoints it: a change rejected and evaluated again gets its
 * branch back.
 */
export async function recordGitHubCheckPush(
  db: D1Database,
  logger: Logger,
  args: {
    changeId: string;
    projectId: string;
    repoOwner: string;
    repoName: string;
    headSha: string;
    workflows: string[];
    now?: string;
  },
): Promise<Result<void, Error>> {
  const now = args.now ?? new Date().toISOString();
  try {
    await db
      .prepare(
        `INSERT INTO github_check_branches (
           change_id, project_id, repo_owner, repo_name, branch, head_sha, workflows,
           state, cleanup_attempts, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?)
         ON CONFLICT (change_id) DO UPDATE SET
           project_id = excluded.project_id,
           head_sha = excluded.head_sha,
           workflows = excluded.workflows,
           -- A different repository means a different pull request.
           pr_number = CASE
             WHEN repo_owner = excluded.repo_owner AND repo_name = excluded.repo_name
             THEN pr_number ELSE NULL END,
           repo_owner = excluded.repo_owner,
           repo_name = excluded.repo_name,
           state = 'active',
           cleanup_attempts = 0,
           last_error = NULL,
           updated_at = excluded.updated_at`,
      )
      .bind(
        args.changeId,
        args.projectId,
        args.repoOwner,
        args.repoName,
        githubChecksBranch(args.changeId),
        args.headSha,
        JSON.stringify(args.workflows),
        now,
        now,
      )
      .run();
    return ok(undefined);
  } catch (error) {
    logger.error("Failed to record a GitHub checks push", toError(error), {
      changeId: args.changeId,
    });
    return err(toError(error));
  }
}

/** Remember the draft pull request opened from the change's branch. */
export async function recordGitHubCheckPullRequest(
  db: D1Database,
  logger: Logger,
  changeId: string,
  prNumber: number,
): Promise<Result<void, Error>> {
  try {
    await db
      .prepare("UPDATE github_check_branches SET pr_number = ?, updated_at = ? WHERE change_id = ?")
      .bind(prNumber, new Date().toISOString(), changeId)
      .run();
    return ok(undefined);
  } catch (error) {
    logger.error("Failed to record a GitHub checks pull request", toError(error), { changeId });
    return err(toError(error));
  }
}

/** A change's branch record, or null when it has none. */
export async function getGitHubCheckBranch(
  db: D1Database,
  logger: Logger,
  changeId: string,
): Promise<Result<GitHubCheckBranch | null, Error>> {
  try {
    const row = await db
      .prepare("SELECT * FROM github_check_branches WHERE change_id = ?")
      .bind(changeId)
      .first<Row>();
    return ok(row ? fromRow(row) : null);
  } catch (error) {
    logger.error("Failed to read a GitHub checks branch", toError(error), { changeId });
    return err(toError(error));
  }
}

/** The open branches of a project whose last push was `headSha`. */
export async function listActiveGitHubCheckBranchesBySha(
  db: D1Database,
  logger: Logger,
  projectId: string,
  headSha: string,
): Promise<Result<GitHubCheckBranch[], Error>> {
  try {
    const rows = await db
      .prepare(
        `SELECT * FROM github_check_branches
         WHERE project_id = ? AND head_sha = ? AND state = 'active'
         ORDER BY change_id LIMIT 10`,
      )
      .bind(projectId, headSha)
      .all<Row>();
    return ok(rows.results.map(fromRow));
  } catch (error) {
    logger.error("Failed to list GitHub checks branches", toError(error), { projectId });
    return err(toError(error));
  }
}

/**
 * Open branches whose change still waits on a GitHub check of the pushed
 * commit: the sweep's fallback for a webhook GitHub did not deliver.
 */
export async function listGitHubCheckBranchesAwaitingResults(
  db: D1Database,
  logger: Logger,
  limit: number,
): Promise<Result<GitHubCheckBranch[], Error>> {
  try {
    const rows = await db
      .prepare(
        `SELECT b.* FROM github_check_branches b
         WHERE b.state = 'active' AND b.head_sha IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM checks
             WHERE checks.change_id = b.change_id AND checks.revision = b.head_sha
               AND checks.source = 'github_actions'
               AND checks.status IN ('queued', 'running')
           )
         ORDER BY b.updated_at LIMIT ?`,
      )
      .bind(limit)
      .all<Row>();
    return ok(rows.results.map(fromRow));
  } catch (error) {
    logger.error("Failed to list GitHub checks branches awaiting results", toError(error));
    return err(toError(error));
  }
}

/** Move a branch to the back of the sweep's queue once its results were read. */
export async function touchGitHubCheckBranch(
  db: D1Database,
  logger: Logger,
  changeId: string,
): Promise<void> {
  try {
    await db
      .prepare("UPDATE github_check_branches SET updated_at = ? WHERE change_id = ?")
      .bind(new Date().toISOString(), changeId)
      .run();
  } catch (error) {
    logger.warn("Could not touch a GitHub checks branch", {
      changeId,
      error: toError(error).message,
    });
  }
}

/** Open branches whose change has merged, been rejected or been reverted. */
export async function listGitHubCheckBranchesToClose(
  db: D1Database,
  logger: Logger,
  limit: number,
): Promise<Result<GitHubCheckBranch[], Error>> {
  try {
    const rows = await db
      .prepare(
        `SELECT b.* FROM github_check_branches b
         LEFT JOIN changes c ON c.id = b.change_id
         WHERE b.state = 'active'
           AND (c.id IS NULL OR c.status IN ('merged', 'rejected', 'reverted'))
         ORDER BY b.updated_at LIMIT ?`,
      )
      .bind(limit)
      .all<Row>();
    return ok(rows.results.map(fromRow));
  } catch (error) {
    logger.error("Failed to list GitHub checks branches to close", toError(error));
    return err(toError(error));
  }
}

/** Most cleanup attempts before a branch is left for a person, with its error. */
export const MAX_GITHUB_CHECK_CLEANUP_ATTEMPTS = 5;

/**
 * Record how one cleanup went: closed when it worked, or one more failed
 * attempt. After the last attempt the row is closed anyway, keeping the error,
 * so the sweep stops spending requests on it.
 */
export async function recordGitHubCheckCleanup(
  db: D1Database,
  logger: Logger,
  changeId: string,
  outcome: { closed: true } | { closed: false; error: string },
): Promise<Result<void, Error>> {
  const now = new Date().toISOString();
  try {
    if (outcome.closed) {
      await db
        .prepare(
          "UPDATE github_check_branches SET state = 'closed', last_error = NULL, updated_at = ? WHERE change_id = ?",
        )
        .bind(now, changeId)
        .run();
    } else {
      await db
        .prepare(
          `UPDATE github_check_branches SET
             cleanup_attempts = cleanup_attempts + 1,
             last_error = ?,
             state = CASE WHEN cleanup_attempts + 1 >= ? THEN 'closed' ELSE state END,
             updated_at = ?
           WHERE change_id = ?`,
        )
        .bind(outcome.error.slice(0, 500), MAX_GITHUB_CHECK_CLEANUP_ATTEMPTS, now, changeId)
        .run();
    }
    return ok(undefined);
  } catch (error) {
    logger.error("Failed to record a GitHub checks cleanup", toError(error), { changeId });
    return err(toError(error));
  }
}

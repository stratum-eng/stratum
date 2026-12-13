/**
 * Storage for pull requests brought in from a GitHub mirror (#420), migration
 * 080.
 *
 * One row per (project, pull request number), pointing at the change that
 * stands for the pull request. The change itself is an ordinary `changes` row
 * whose status is `external` until a maintainer imports it.
 *
 * Every transition is one statement or one batch, because the things that race
 * here are separate Worker invocations: two webhook deliveries for the same
 * pull request, a webhook and a maintainer's import, a merge and the closure
 * pass. Where a write must not happen twice, the condition is in the SQL.
 *
 * Nothing in this module reads GitHub or git. It stores what its callers have
 * already validated; see `src/github/mirror-pulls.ts` for what that means for
 * each field.
 */

import type { D1Database } from "@cloudflare/workers-types";
import { AppError } from "../utils/errors";
import { newId } from "../utils/ids";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";

/** GitHub's view of the pull request, as last reported. */
export type ExternalPrState = "open" | "closed" | "merged";

/**
 * Where closing the pull request on GitHub has got to, once its change merged.
 *
 * - `none` — nothing done yet.
 * - `commented` — the link back to the change is posted. GitHub is being given
 *   time to mark the pull request merged by itself before Stratum closes it.
 * - `done` — the pull request is merged or closed on GitHub.
 * - `failed` — retries are spent, or GitHub refused in a way no retry fixes.
 */
export type ExternalPrClosureState = "none" | "commented" | "done" | "failed";

/** One author of the commits a pull request carries. */
export interface CommitAuthor {
  name: string;
  email: string;
}

export interface ExternalPullRequest {
  projectId: string;
  prNumber: number;
  changeId: string;
  repoOwner: string;
  repoName: string;
  /** The GitHub login that opened the pull request. */
  authorLogin: string;
  /** The pull request's title. Data: shown escaped, never interpreted. */
  title: string;
  /** Newest head commit GitHub reported. */
  headSha: string;
  /** Head commit the workspace holds; absent until the first import. */
  importedHeadSha?: string;
  commits?: number;
  changedFiles?: number;
  /** Why the newest head cannot be imported, when it cannot. */
  refusalCode?: string;
  refusalReason?: string;
  /** Authors of the imported commits. */
  commitAuthors: CommitAuthor[];
  agreementConfirmedBy?: string;
  agreementConfirmedAt?: string;
  importedBy?: string;
  importedAt?: string;
  prState: ExternalPrState;
  closureState: ExternalPrClosureState;
  closureAttempts: number;
  closureError?: string;
  closureCommentId?: number;
  closureUpdatedAt?: string;
  createdAt: string;
  updatedAt: string;
}

interface ExternalPullRequestRow {
  project_id: string;
  pr_number: number;
  change_id: string;
  repo_owner: string;
  repo_name: string;
  author_login: string;
  title: string;
  head_sha: string;
  imported_head_sha: string | null;
  commits: number | null;
  changed_files: number | null;
  refusal_code: string | null;
  refusal_reason: string | null;
  commit_authors: string | null;
  agreement_confirmed_by: string | null;
  agreement_confirmed_at: string | null;
  imported_by: string | null;
  imported_at: string | null;
  pr_state: string;
  closure_state: string;
  closure_attempts: number;
  closure_error: string | null;
  closure_comment_id: number | null;
  closure_updated_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Statuses a change does not leave because of something that happened to its
 * pull request. `promoted` is not among them: it is a layer-mode status a
 * mirrored project's change cannot reach, and if one somehow did, a closed
 * pull request should still close it.
 */
const SETTLED_CHANGE_STATUSES = ["merged", "rejected", "reverted"] as const;
const SETTLED_LIST = SETTLED_CHANGE_STATUSES.map((status) => `'${status}'`).join(", ");

/** The stored JSON list of commit authors; anything malformed reads as no authors. */
function parseAuthors(raw: string | null): CommitAuthor[] {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry): CommitAuthor[] => {
      const candidate = entry as { name?: unknown; email?: unknown } | null;
      return typeof candidate?.name === "string" && typeof candidate.email === "string"
        ? [{ name: candidate.name, email: candidate.email }]
        : [];
    });
  } catch {
    return [];
  }
}

/** A row as the record the rest of the code uses, with unknown states read as the safest one. */
function fromRow(row: ExternalPullRequestRow): ExternalPullRequest {
  const prState: ExternalPrState =
    row.pr_state === "closed" || row.pr_state === "merged" ? row.pr_state : "open";
  const closureState: ExternalPrClosureState =
    row.closure_state === "commented" ||
    row.closure_state === "done" ||
    row.closure_state === "failed"
      ? row.closure_state
      : "none";
  return {
    projectId: row.project_id,
    prNumber: row.pr_number,
    changeId: row.change_id,
    repoOwner: row.repo_owner,
    repoName: row.repo_name,
    authorLogin: row.author_login,
    title: row.title,
    headSha: row.head_sha,
    ...(row.imported_head_sha !== null ? { importedHeadSha: row.imported_head_sha } : {}),
    ...(row.commits !== null ? { commits: row.commits } : {}),
    ...(row.changed_files !== null ? { changedFiles: row.changed_files } : {}),
    ...(row.refusal_code !== null ? { refusalCode: row.refusal_code } : {}),
    ...(row.refusal_reason !== null ? { refusalReason: row.refusal_reason } : {}),
    commitAuthors: parseAuthors(row.commit_authors),
    ...(row.agreement_confirmed_by !== null
      ? { agreementConfirmedBy: row.agreement_confirmed_by }
      : {}),
    ...(row.agreement_confirmed_at !== null
      ? { agreementConfirmedAt: row.agreement_confirmed_at }
      : {}),
    ...(row.imported_by !== null ? { importedBy: row.imported_by } : {}),
    ...(row.imported_at !== null ? { importedAt: row.imported_at } : {}),
    prState,
    closureState,
    closureAttempts: row.closure_attempts,
    ...(row.closure_error !== null ? { closureError: row.closure_error } : {}),
    ...(row.closure_comment_id !== null ? { closureCommentId: row.closure_comment_id } : {}),
    ...(row.closure_updated_at !== null ? { closureUpdatedAt: row.closure_updated_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Log a failed statement and return the error callers pass on. */
function storageError(message: string, error: unknown, logger: Logger): AppError {
  logger.error(message, error instanceof Error ? error : undefined);
  return new AppError(message, "DATABASE_ERROR", 500);
}

/** Stored text is trimmed: these columns are rendered to people. */
const MAX_STORED_TEXT = 500;
/** Cut text to the stored length, marking the cut. */
const trim = (text: string): string =>
  text.length > MAX_STORED_TEXT ? `${text.slice(0, MAX_STORED_TEXT - 1)}…` : text;

/**
 * Reads the record for one pull request of a project.
 *
 * @returns The record, or null when the pull request was never brought in
 */
export async function getExternalPullRequest(
  db: D1Database,
  logger: Logger,
  projectId: string,
  prNumber: number,
): Promise<Result<ExternalPullRequest | null, AppError>> {
  try {
    const row = await db
      .prepare("SELECT * FROM external_pull_requests WHERE project_id = ? AND pr_number = ?")
      .bind(projectId, prNumber)
      .first<ExternalPullRequestRow>();
    return ok(row ? fromRow(row) : null);
  } catch (error) {
    return err(storageError("Failed to read external pull request", error, logger));
  }
}

/**
 * Reads the pull request a change stands for.
 *
 * @returns The record, or null for a change that did not come from a mirror
 */
export async function getExternalPullRequestByChange(
  db: D1Database,
  logger: Logger,
  changeId: string,
): Promise<Result<ExternalPullRequest | null, AppError>> {
  try {
    const row = await db
      .prepare("SELECT * FROM external_pull_requests WHERE change_id = ?")
      .bind(changeId)
      .first<ExternalPullRequestRow>();
    return ok(row ? fromRow(row) : null);
  } catch (error) {
    return err(storageError("Failed to read external pull request for change", error, logger));
  }
}

/** What a webhook knows about a pull request when it first sees it. */
export interface ExternalPullRequestFacts {
  projectId: string;
  /** `namespace/slug`, the form `changes.project` holds for every other change. */
  projectName: string;
  prNumber: number;
  repoOwner: string;
  repoName: string;
  authorLogin: string;
  title: string;
  headSha: string;
  commits?: number;
  changedFiles?: number;
  refusal?: { code: string; reason: string };
}

export type CreateExternalChangeOutcome =
  | { status: "created"; record: ExternalPullRequest }
  /** Another delivery created it first. */
  | { status: "exists"; record: ExternalPullRequest }
  /** The project already has `cap` external changes waiting. */
  | { status: "capped" };

/**
 * Creates the change for a pull request seen for the first time, or — with
 * `replace` — a fresh change for one whose previous change was closed.
 *
 * The cap is enforced in the INSERT itself, so two deliveries arriving together
 * cannot both slip under it, and the change and its record are written in one
 * batch, so neither exists without the other.
 *
 * The workspace named here does not exist yet. It is created by the first
 * import; until then the name only reserves it.
 *
 * @param cap - Most changes in status `external` the project may hold
 */
export async function createExternalChange(
  db: D1Database,
  logger: Logger,
  facts: ExternalPullRequestFacts,
  cap: number,
  options: { replace?: boolean } = {},
): Promise<Result<CreateExternalChangeOutcome, AppError>> {
  const changeId = newId("chg");
  const now = new Date().toISOString();
  // A full UUID, for the reason the gated push uses one: a short suffix can
  // collide, and a collision would point this change at someone else's
  // workspace.
  const workspace = `pr-${facts.prNumber}-${crypto.randomUUID()}`;
  const underCap =
    "(SELECT COUNT(*) FROM changes WHERE project_id = ? AND status = 'external') < ?";
  try {
    const insertChange = db
      .prepare(
        `INSERT INTO changes (id, project, project_id, workspace, status, created_at)
         SELECT ?, ?, ?, ?, 'external', ?
          WHERE ${underCap}
            AND ${
              options.replace === true
                ? `EXISTS (SELECT 1 FROM external_pull_requests e JOIN changes c ON c.id = e.change_id
                            WHERE e.project_id = ? AND e.pr_number = ? AND c.status IN (${SETTLED_LIST}))`
                : "NOT EXISTS (SELECT 1 FROM external_pull_requests WHERE project_id = ? AND pr_number = ?)"
            }`,
      )
      .bind(
        changeId,
        facts.projectName,
        facts.projectId,
        workspace,
        now,
        facts.projectId,
        cap,
        facts.projectId,
        facts.prNumber,
      );
    const created = "EXISTS (SELECT 1 FROM changes WHERE id = ?)";
    const writeRecord =
      options.replace === true
        ? db
            .prepare(
              `UPDATE external_pull_requests
                  SET change_id = ?, author_login = ?, title = ?, head_sha = ?,
                      imported_head_sha = NULL, commits = ?, changed_files = ?,
                      refusal_code = ?, refusal_reason = ?, commit_authors = NULL,
                      agreement_confirmed_by = NULL, agreement_confirmed_at = NULL,
                      imported_by = NULL, imported_at = NULL, pr_state = 'open',
                      closure_state = 'none', closure_attempts = 0, closure_error = NULL,
                      closure_comment_id = NULL, closure_updated_at = NULL, updated_at = ?
                WHERE project_id = ? AND pr_number = ? AND ${created}`,
            )
            .bind(
              changeId,
              facts.authorLogin,
              trim(facts.title),
              facts.headSha,
              facts.commits ?? null,
              facts.changedFiles ?? null,
              facts.refusal?.code ?? null,
              facts.refusal ? trim(facts.refusal.reason) : null,
              now,
              facts.projectId,
              facts.prNumber,
              changeId,
            )
        : db
            .prepare(
              `INSERT INTO external_pull_requests
                 (project_id, pr_number, change_id, repo_owner, repo_name, author_login, title,
                  head_sha, commits, changed_files, refusal_code, refusal_reason,
                  created_at, updated_at)
               SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                WHERE ${created}`,
            )
            .bind(
              facts.projectId,
              facts.prNumber,
              changeId,
              facts.repoOwner,
              facts.repoName,
              facts.authorLogin,
              trim(facts.title),
              facts.headSha,
              facts.commits ?? null,
              facts.changedFiles ?? null,
              facts.refusal?.code ?? null,
              facts.refusal ? trim(facts.refusal.reason) : null,
              now,
              now,
              changeId,
            );
    await db.batch([insertChange, writeRecord]);

    const stored = await getExternalPullRequest(db, logger, facts.projectId, facts.prNumber);
    if (!stored.success) return stored;
    if (stored.data !== null && stored.data.changeId === changeId) {
      return ok({ status: "created", record: stored.data });
    }
    // Nothing was written. Either the record was already there (a concurrent
    // delivery, or a replace whose change was not closed after all), or the
    // project is at its cap.
    if (stored.data !== null && options.replace !== true) {
      return ok({ status: "exists", record: stored.data });
    }
    if (stored.data !== null) {
      const live = await db
        .prepare(`SELECT 1 AS live FROM changes WHERE id = ? AND status NOT IN (${SETTLED_LIST})`)
        .bind(stored.data.changeId)
        .first<{ live: number }>();
      if (live) return ok({ status: "exists", record: stored.data });
    }
    return ok({ status: "capped" });
  } catch (error) {
    return err(storageError("Failed to create external change", error, logger));
  }
}

/**
 * Records a new head (or new title, or new counts) for a pull request.
 *
 * A refusal describes one head, so it is replaced along with it: cleared unless
 * the caller supplies one for the new head.
 */
export async function updateExternalPullRequestHead(
  db: D1Database,
  logger: Logger,
  input: {
    projectId: string;
    prNumber: number;
    headSha: string;
    title: string;
    commits?: number;
    changedFiles?: number;
    refusal?: { code: string; reason: string };
  },
): Promise<Result<void, AppError>> {
  try {
    await db
      .prepare(
        `UPDATE external_pull_requests
            SET head_sha = ?, title = ?, commits = ?, changed_files = ?,
                refusal_code = ?, refusal_reason = ?, pr_state = 'open', updated_at = ?
          WHERE project_id = ? AND pr_number = ?`,
      )
      .bind(
        input.headSha,
        trim(input.title),
        input.commits ?? null,
        input.changedFiles ?? null,
        input.refusal?.code ?? null,
        input.refusal ? trim(input.refusal.reason) : null,
        new Date().toISOString(),
        input.projectId,
        input.prNumber,
      )
      .run();
    return ok(undefined);
  } catch (error) {
    return err(storageError("Failed to update external pull request", error, logger));
  }
}

/**
 * Sends an imported change back to `external` because its pull request has new
 * commits, and dismisses the approvals given for the old ones.
 *
 * This is what makes the old revision's verdict and checks stop counting: an
 * `external` change is refused by every merge path whatever it has pinned, and
 * the next import pins a new revision that the old checks do not belong to.
 * Moving an `evaluating` change is deliberate too — its pending run then finds
 * the status changed and records nothing.
 *
 * Every caller decides to do this from a head it read a moment earlier, and a
 * maintainer may have imported the new head since. So the statement checks
 * for itself that the pull request's head is still past the imported one: a
 * change whose new head has been imported is left alone, with its approvals.
 * `forRunId` narrows it further, for an evaluation run acting on its own
 * behalf: it moves the change only while that run is still the current one.
 *
 * @returns Whether the status moved, and whose approvals were dismissed
 */
export async function supersedeImportedChange(
  db: D1Database,
  logger: Logger,
  changeId: string,
  options: { forRunId?: string } = {},
): Promise<Result<{ superseded: boolean; dismissedReviewerIds: string[] }, AppError>> {
  try {
    const runClause = options.forRunId !== undefined ? " AND eval_run_id = ?" : "";
    const moveBinds = options.forRunId !== undefined ? [changeId, options.forRunId] : [changeId];
    const [moved, dismissed] = await db.batch<{ id?: string; reviewer_id?: string }>([
      db
        .prepare(
          `UPDATE changes SET status = 'external'
            WHERE id = ? AND status NOT IN (${SETTLED_LIST}, 'external')${runClause}
              AND EXISTS (
                SELECT 1 FROM external_pull_requests e
                 WHERE e.change_id = changes.id
                   AND e.head_sha IS NOT e.imported_head_sha
              )
        RETURNING id`,
        )
        .bind(...moveBinds),
      // Runs second, in the same transaction, so it sees the status the first
      // statement left. An `external` change has no approvals worth keeping
      // whichever statement made it so.
      db
        .prepare(
          `DELETE FROM change_reviews
            WHERE change_id = ? AND verdict = 'approve'
              AND (SELECT status FROM changes WHERE id = ?) = 'external'
        RETURNING reviewer_id`,
        )
        .bind(changeId, changeId),
    ]);
    return ok({
      superseded: (moved?.results ?? []).length > 0,
      dismissedReviewerIds: (dismissed?.results ?? []).flatMap((row) =>
        typeof row.reviewer_id === "string" ? [row.reviewer_id] : [],
      ),
    });
  } catch (error) {
    return err(storageError("Failed to supersede imported change", error, logger));
  }
}

/**
 * Records that the pull request was closed (or merged) on GitHub, and closes
 * its change unless the change is already settled.
 *
 * A change Stratum merged stays `merged`: the `closed` event that follows
 * Stratum's own closing of the pull request must not turn it into `rejected`.
 * For such a change this also finishes the closure — but only once the link
 * back has been posted. GitHub can mark a pull request merged, and say so,
 * before the pass that comments on it has run; settling it here would mean the
 * comment is never written.
 *
 * @returns Whether the change was closed by this call
 */
export async function closeExternalPullRequest(
  db: D1Database,
  logger: Logger,
  input: { projectId: string; prNumber: number; changeId: string; prState: "closed" | "merged" },
): Promise<Result<{ changeClosed: boolean }, AppError>> {
  const now = new Date().toISOString();
  try {
    const [, closed] = await db.batch<{ id: string }>([
      db
        .prepare(
          `UPDATE external_pull_requests
              SET pr_state = ?, updated_at = ?,
                  closure_state = CASE
                    WHEN closure_state = 'commented'
                     AND (SELECT status FROM changes WHERE id = ?) = 'merged' THEN 'done'
                    ELSE closure_state END,
                  closure_updated_at = CASE
                    WHEN closure_state = 'commented'
                     AND (SELECT status FROM changes WHERE id = ?) = 'merged' THEN ?
                    ELSE closure_updated_at END
            WHERE project_id = ? AND pr_number = ? AND change_id = ?`,
        )
        .bind(
          input.prState,
          now,
          input.changeId,
          input.changeId,
          now,
          input.projectId,
          input.prNumber,
          input.changeId,
        ),
      db
        .prepare(
          `UPDATE changes SET status = 'rejected'
            WHERE id = ? AND status NOT IN (${SETTLED_LIST})
        RETURNING id`,
        )
        .bind(input.changeId),
    ]);
    return ok({ changeClosed: (closed?.results ?? []).length > 0 });
  } catch (error) {
    return err(storageError("Failed to close external pull request", error, logger));
  }
}

/** Records why the pull request's current head cannot be imported. */
export async function recordExternalRefusal(
  db: D1Database,
  logger: Logger,
  input: { projectId: string; prNumber: number; headSha: string; code: string; reason: string },
): Promise<Result<void, AppError>> {
  try {
    await db
      .prepare(
        `UPDATE external_pull_requests
            SET refusal_code = ?, refusal_reason = ?, head_sha = ?, updated_at = ?
          WHERE project_id = ? AND pr_number = ?`,
      )
      .bind(
        input.code,
        trim(input.reason),
        input.headSha,
        new Date().toISOString(),
        input.projectId,
        input.prNumber,
      )
      .run();
    return ok(undefined);
  } catch (error) {
    return err(storageError("Failed to record external pull request refusal", error, logger));
  }
}

/**
 * Records a completed import: what the workspace now holds, who brought it in,
 * and — where the project asks for it — who confirmed the contributor
 * agreement.
 *
 * `head_sha` is deliberately not written. It is the newest head GitHub has
 * reported, and a push that landed while the import ran may already have moved
 * it past what was imported; the caller compares the two afterwards.
 *
 * The importer becomes the change's author of record. That is what excludes
 * their own approval from `merge.requiredApprovals` and from the one approval a
 * change to protected config always needs: the person who chose to bring a
 * stranger's code in is not the independent reviewer of it.
 *
 * Commit authors whose email belongs to an account being deleted are left out
 * (SI-196), so an import that runs during the erasure can't record the email
 * {@link eraseCommitAuthorEmail} is taking out. The write itself checks for
 * such an account in the same statement, so an account marked between the
 * read and the write is caught too: the authors are filtered again and the
 * write retried, up to {@link ERASE_ATTEMPTS} times, and an account still
 * appearing after that is a `CONFLICT`.
 */
export async function recordExternalImport(
  db: D1Database,
  logger: Logger,
  input: {
    projectId: string;
    prNumber: number;
    changeId: string;
    importedHeadSha: string;
    importedBy: string;
    commitAuthors: CommitAuthor[];
    agreementConfirmed: boolean;
  },
): Promise<Result<void, AppError>> {
  const now = new Date().toISOString();
  try {
    let authors = input.commitAuthors;
    for (let attempt = 0; attempt < ERASE_ATTEMPTS; attempt++) {
      const erasing = await emailsBeingErased(db, authors);
      if (erasing.size > 0) {
        authors = authors.filter((author) => !erasing.has(normalizeEmail(author.email)));
      }
      const kept = JSON.stringify(authors);
      const [recorded] = await db.batch([
        db
          .prepare(
            `UPDATE external_pull_requests
                SET imported_head_sha = ?, imported_by = ?, imported_at = ?,
                    commit_authors = ?, refusal_code = NULL, refusal_reason = NULL,
                    agreement_confirmed_by = CASE WHEN ? = 1 THEN ? ELSE agreement_confirmed_by END,
                    agreement_confirmed_at = CASE WHEN ? = 1 THEN ? ELSE agreement_confirmed_at END,
                    updated_at = ?
              WHERE project_id = ? AND pr_number = ? AND change_id = ?
                AND NOT EXISTS (${ERASING_AUTHOR_SQL})`,
          )
          .bind(
            input.importedHeadSha,
            input.importedBy,
            now,
            kept,
            input.agreementConfirmed ? 1 : 0,
            input.importedBy,
            input.agreementConfirmed ? 1 : 0,
            now,
            now,
            input.projectId,
            input.prNumber,
            input.changeId,
            kept,
          ),
        // Only when the statement above recorded this import (same batch, so
        // the same transaction): a retried or refused write leaves the change
        // as it was.
        db
          .prepare(
            `UPDATE changes SET created_by_user_id = ? WHERE id = ? AND status = 'external'
               AND EXISTS (SELECT 1 FROM external_pull_requests
                            WHERE project_id = ? AND pr_number = ? AND change_id = ?
                              AND imported_at = ? AND imported_by = ?)`,
          )
          .bind(
            input.importedBy,
            input.changeId,
            input.projectId,
            input.prNumber,
            input.changeId,
            now,
            input.importedBy,
          ),
      ]);
      if ((recorded?.meta?.changes ?? 0) > 0) return ok(undefined);
      // Nothing written: either there is no such row (as before, not an
      // error) or an author's account was marked for deletion after the read
      // above, in which case the next pass filters again. An account deleted
      // in between is no longer filtered, as for any import after it is gone.
      const row = await db
        .prepare(
          "SELECT 1 AS found FROM external_pull_requests WHERE project_id = ? AND pr_number = ? AND change_id = ?",
        )
        .bind(input.projectId, input.prNumber, input.changeId)
        .first<{ found: number }>();
      if (row === null) return ok(undefined);
    }
    return err(
      new AppError(
        "A commit author's account kept being marked for deletion during the import",
        "CONFLICT",
        409,
        { projectId: input.projectId, prNumber: input.prNumber },
      ),
    );
  } catch (error) {
    return err(storageError("Failed to record external import", error, logger));
  }
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * A subquery that finds an account being deleted whose email is one of the
 * authors in a JSON list bound once (`json_each`), so the bind count doesn't
 * grow with the number of authors.
 */
const ERASING_AUTHOR_SQL = `SELECT 1 FROM users u, json_each(?) a
   WHERE u.deleting_at IS NOT NULL
     AND lower(trim(u.email)) = lower(trim(json_extract(a.value, '$.email')))`;

/** The normalized emails among `authors` that belong to an account being deleted. */
async function emailsBeingErased(db: D1Database, authors: CommitAuthor[]): Promise<Set<string>> {
  if (authors.length === 0) return new Set();
  const rows = await db
    .prepare(
      `SELECT DISTINCT lower(trim(u.email)) AS email FROM users u, json_each(?) a
        WHERE u.deleting_at IS NOT NULL
          AND lower(trim(u.email)) = lower(trim(json_extract(a.value, '$.email')))`,
    )
    .bind(JSON.stringify(authors))
    .all<{ email: string }>();
  return new Set(rows.results.map((row) => row.email));
}

/** A merged change's pull request that still has to be settled on GitHub. */
export interface PullRequestToSettle {
  record: ExternalPullRequest;
  /** When the change merged in Stratum. */
  mergedAt: string;
}

/**
 * Pull requests of one project whose change has merged and which are not yet
 * settled on GitHub.
 *
 * A `commented` one is returned only once `commentedBefore` has passed since
 * its comment: that pause is what gives GitHub the chance to mark the pull
 * request merged by itself.
 */
export async function listPullRequestsToSettle(
  db: D1Database,
  logger: Logger,
  input: { projectId: string; commentedBefore: string; limit: number },
): Promise<Result<PullRequestToSettle[], AppError>> {
  try {
    const rows = await db
      .prepare(
        `SELECT e.*, c.merged_at AS change_merged_at
           FROM external_pull_requests e
           JOIN changes c ON c.id = e.change_id
          WHERE e.project_id = ?
            AND c.status = 'merged'
            AND (e.closure_state = 'none'
                 OR (e.closure_state = 'commented' AND e.closure_updated_at <= ?))
          ORDER BY e.updated_at ASC
          LIMIT ?`,
      )
      .bind(input.projectId, input.commentedBefore, input.limit)
      .all<ExternalPullRequestRow & { change_merged_at: string | null }>();
    return ok(
      rows.results.map((row) => ({
        record: fromRow(row),
        mergedAt: row.change_merged_at ?? row.updated_at,
      })),
    );
  } catch (error) {
    return err(storageError("Failed to list pull requests to settle", error, logger));
  }
}

/**
 * Projects that have a merged change whose pull request is not settled. The
 * five-minute sweep's entry point: it finds the projects, and each is then
 * settled against its own mirror.
 *
 * Only projects with an enabled mirror are listed. One without cannot be
 * settled, and a batch filled with those would keep every other project from
 * its retries. Their records stay pending, and are picked up again once the
 * mirror is back.
 */
export async function listProjectsWithPullRequestsToSettle(
  db: D1Database,
  logger: Logger,
  limit: number,
): Promise<Result<string[], AppError>> {
  try {
    const rows = await db
      .prepare(
        `SELECT DISTINCT e.project_id AS project_id
           FROM external_pull_requests e
           JOIN changes c ON c.id = e.change_id
           JOIN push_mirrors m ON m.project_id = e.project_id AND m.enabled = 1
          WHERE c.status = 'merged' AND e.closure_state IN ('none', 'commented')
          LIMIT ?`,
      )
      .bind(limit)
      .all<{ project_id: string }>();
    return ok(rows.results.map((row) => row.project_id));
  } catch (error) {
    return err(storageError("Failed to list projects with pull requests to settle", error, logger));
  }
}

/**
 * Records one step of settling a pull request on GitHub.
 *
 * The write is conditional on the state the caller read, so two passes that
 * race (a mirror run and the sweep) cannot both advance the same pull request —
 * the second finds the state moved and writes nothing.
 *
 * @returns Whether this call made the transition
 */
export async function recordPullRequestClosure(
  db: D1Database,
  logger: Logger,
  input: {
    projectId: string;
    prNumber: number;
    from: ExternalPrClosureState;
    to: ExternalPrClosureState;
    commentId?: number;
    prState?: ExternalPrState;
    /** Set on a failed attempt; cleared by a successful step. */
    error?: string;
    /** Count this call as a failed attempt. */
    failedAttempt?: boolean;
  },
): Promise<Result<boolean, AppError>> {
  try {
    const result = await db
      .prepare(
        `UPDATE external_pull_requests
            SET closure_state = ?,
                closure_comment_id = COALESCE(?, closure_comment_id),
                pr_state = COALESCE(?, pr_state),
                closure_error = ?,
                closure_attempts = closure_attempts + ?,
                closure_updated_at = ?,
                updated_at = ?
          WHERE project_id = ? AND pr_number = ? AND closure_state = ?`,
      )
      .bind(
        input.to,
        input.commentId ?? null,
        input.prState ?? null,
        input.error !== undefined ? trim(input.error) : null,
        input.failedAttempt === true ? 1 : 0,
        new Date().toISOString(),
        new Date().toISOString(),
        input.projectId,
        input.prNumber,
        input.from,
      )
      .run();
    return ok((result.meta?.changes ?? 0) > 0);
  } catch (error) {
    return err(storageError("Failed to record pull request closure", error, logger));
  }
}

/**
 * Which of the given changes came from a mirror's pull request. One query for
 * a whole batch.
 */
export async function listExternalChangeIds(
  db: D1Database,
  logger: Logger,
  changeIds: string[],
): Promise<Result<Set<string>, AppError>> {
  if (changeIds.length === 0) return ok(new Set());
  try {
    const rows = await db
      .prepare(
        `SELECT change_id FROM external_pull_requests WHERE change_id IN (${changeIds
          .map(() => "?")
          .join(", ")})`,
      )
      .bind(...changeIds)
      .all<{ change_id: string }>();
    return ok(new Set(rows.results.map((row) => row.change_id)));
  } catch (error) {
    return err(storageError("Failed to look up external changes", error, logger));
  }
}

/** How many times erasure re-reads a row an import keeps changing. */
const ERASE_ATTEMPTS = 3;

/**
 * Take an erased account's email out of every recorded pull request's
 * `commit_authors` (SI-184). The whole entry goes, name included: a placeholder
 * address would only put a `Co-authored-by` trailer with a made-up address and
 * the person's name on the next squash. The commits themselves are not touched.
 *
 * The email is matched without regard to case, the way `coAuthorTrailers`
 * dedupes. `instr` narrows the rows in SQL and the exact match is done on the
 * parsed list, so an address that only contains this one is left alone. Each
 * row is rewritten only if `commit_authors` still holds what was read; when an
 * import changed it in between, the row is read again and the rewrite retried,
 * and a row still changing after {@link ERASE_ATTEMPTS} tries is an error, so
 * the cascade records a residual and the re-drive comes back for it.
 *
 * @returns How many rows were rewritten
 */
export async function eraseCommitAuthorEmail(
  db: D1Database,
  logger: Logger,
  email: string,
): Promise<Result<number, AppError>> {
  const needle = email.trim().toLowerCase();
  if (needle === "") return ok(0);
  try {
    const rows = await db
      .prepare(
        `SELECT project_id, pr_number, commit_authors FROM external_pull_requests
          WHERE commit_authors IS NOT NULL AND instr(lower(commit_authors), ?) > 0`,
      )
      .bind(needle)
      .all<{ project_id: string; pr_number: number; commit_authors: string }>();
    let rewritten = 0;
    for (const row of rows.results) {
      let current: string | null = row.commit_authors;
      let settled = false;
      for (let attempt = 0; attempt < ERASE_ATTEMPTS && !settled; attempt++) {
        if (current === null) {
          settled = true;
          break;
        }
        const authors = parseAuthors(current);
        const kept = authors.filter((author) => author.email.trim().toLowerCase() !== needle);
        if (kept.length === authors.length) {
          settled = true;
          break;
        }
        const result = await db
          .prepare(
            `UPDATE external_pull_requests SET commit_authors = ?, updated_at = ?
              WHERE project_id = ? AND pr_number = ? AND commit_authors = ?`,
          )
          .bind(
            JSON.stringify(kept),
            new Date().toISOString(),
            row.project_id,
            row.pr_number,
            current,
          )
          .run();
        if ((result.meta?.changes ?? 0) > 0) {
          rewritten += 1;
          settled = true;
          break;
        }
        // Changed since it was read (or deleted): read it again.
        const fresh = await db
          .prepare(
            "SELECT commit_authors FROM external_pull_requests WHERE project_id = ? AND pr_number = ?",
          )
          .bind(row.project_id, row.pr_number)
          .first<{ commit_authors: string | null }>();
        current = fresh?.commit_authors ?? null;
      }
      const stillNamed =
        current !== null &&
        parseAuthors(current).some((author) => author.email.trim().toLowerCase() === needle);
      if (!settled && stillNamed) {
        return err(
          new AppError(
            "A pull request's commit authors kept changing during erasure",
            "CONFLICT",
            409,
            { projectId: row.project_id, prNumber: row.pr_number },
          ),
        );
      }
    }
    return ok(rewritten);
  } catch (error) {
    return err(storageError("Failed to erase a commit author email", error, logger));
  }
}

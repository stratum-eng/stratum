/**
 * Reviewer jobs (SI-33, migration 098): an AI review that runs after the fast
 * gates, as its own queue message, instead of inside the evaluation run.
 *
 * A job is created only alongside its run's verdict, by the statement from
 * {@link insertReviewerJobStatement}, which lands only while the change is
 * still waiting on that run. A job moves `queued` → `running` → `done` or
 * `failed`, and any open job becomes `superseded` when its change starts a new
 * run. Every move is one conditional UPDATE that only an open job matches, so a
 * redelivered message or a late result can never reopen a finished job.
 *
 * Jobs are created only when the operator turns on `ASYNC_REVIEW`; while the
 * table is empty every reader here finds nothing and evaluation behaves as
 * before.
 */
import { REVIEWER_KINDS, type ReviewerKind } from "../evaluation/reviewer";
import type { EvalPolicy } from "../evaluation/types";
import { AppError } from "../utils/errors";
import { newId } from "../utils/ids";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";

export type { ReviewerKind } from "../evaluation/reviewer";

export type ReviewerJobStatus = "queued" | "running" | "done" | "failed" | "superseded";

/**
 * How the review counts. `blocking` holds the change in `evaluating` until it
 * lands; `advisory` lets the verdict land first and fills in a pending row.
 */
export type ReviewerJobMode = "blocking" | "advisory";

const MODES: readonly ReviewerJobMode[] = ["blocking", "advisory"];
const STATUSES: readonly ReviewerJobStatus[] = [
  "queued",
  "running",
  "done",
  "failed",
  "superseded",
];

/** The statuses of a job still to finish. Matches the SQL in {@link OPEN}. */
export const OPEN_REVIEWER_JOB_STATUSES: readonly ReviewerJobStatus[] = ["queued", "running"];

/** SQL for "the job is still open", the guard on every move. */
const OPEN = "status IN ('queued', 'running')";

/** The reason a job superseded by a newer evaluation run records. */
export const REVIEWER_JOB_SUPERSEDED_REASON = "Superseded by a newer evaluation run.";

export interface ReviewerJob {
  id: string;
  changeId: string;
  /** The evaluation run (`changes.eval_run_id`) that made the job. */
  runId: string;
  reviewer: ReviewerKind;
  /** The workspace tip and merge base the run evaluated. */
  evaluatedSha: string;
  mergeBaseSha: string;
  mode: ReviewerJobMode;
  status: ReviewerJobStatus;
  /** How many times a consumer has started it. */
  attempts: number;
  /** The policy the run was evaluated under. */
  policy: EvalPolicy;
  /**
   * Blocking only: the fast gates' results, as JSON, for the verdict the job
   * completes. Its shape belongs to whoever writes it.
   */
  gate?: string;
  /** Advisory only: the pending `eval_runs` row the review fills in. */
  placeholderEvalRunId?: string;
  /** The user who asked for the run, for metering. */
  actorUserId?: string;
  /** When an open job is failed instead of waited on. */
  deadlineAt: string;
  createdAt: string;
  /** When a consumer first started it. */
  startedAt?: string;
  finishedAt?: string;
  /** Why it failed or was superseded. */
  reason?: string;
}

/** What a caller decides about a new job; the rest is set here. */
export interface NewReviewerJob {
  changeId: string;
  runId: string;
  reviewer: ReviewerKind;
  evaluatedSha: string;
  mergeBaseSha: string;
  mode: ReviewerJobMode;
  policy: EvalPolicy;
  gate?: string;
  placeholderEvalRunId?: string;
  actorUserId?: string;
  deadlineAt: string;
  now?: string;
}

interface ReviewerJobRow {
  id: string;
  change_id: string;
  run_id: string;
  reviewer: string;
  evaluated_sha: string;
  merge_base_sha: string;
  mode: string;
  status: string;
  attempts: number;
  policy: string;
  gate: string | null;
  placeholder_eval_run_id: string | null;
  actor_user_id: string | null;
  deadline_at: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  reason: string | null;
}

function dbError(error: unknown, operation: string): AppError {
  return error instanceof AppError
    ? error
    : new AppError(
        error instanceof Error ? error.message : `Failed to ${operation}`,
        "DATABASE_ERROR",
        500,
        { operation },
      );
}

function parsePolicy(value: string): EvalPolicy | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null) return null;
    if (!Array.isArray((parsed as { evaluators?: unknown }).evaluators)) return null;
    return parsed as EvalPolicy;
  } catch {
    return null;
  }
}

/** A row as a job, or null when a value is not one this code knows. */
function rowToReviewerJob(row: ReviewerJobRow): ReviewerJob | null {
  const reviewer = REVIEWER_KINDS.find((kind) => kind === row.reviewer);
  const mode = MODES.find((m) => m === row.mode);
  const status = STATUSES.find((s) => s === row.status);
  const policy = parsePolicy(row.policy);
  if (reviewer === undefined || mode === undefined || status === undefined || policy === null) {
    return null;
  }
  const job: ReviewerJob = {
    id: row.id,
    changeId: row.change_id,
    runId: row.run_id,
    reviewer,
    evaluatedSha: row.evaluated_sha,
    mergeBaseSha: row.merge_base_sha,
    mode,
    status,
    attempts: row.attempts,
    policy,
    deadlineAt: row.deadline_at,
    createdAt: row.created_at,
  };
  if (row.gate !== null) job.gate = row.gate;
  if (row.placeholder_eval_run_id !== null) job.placeholderEvalRunId = row.placeholder_eval_run_id;
  if (row.actor_user_id !== null) job.actorUserId = row.actor_user_id;
  if (row.started_at !== null) job.startedAt = row.started_at;
  if (row.finished_at !== null) job.finishedAt = row.finished_at;
  if (row.reason !== null) job.reason = row.reason;
  return job;
}

/** One row read back, where a row this code cannot read is an error, not "none". */
function oneJob(
  row: ReviewerJobRow | null,
  operation: string,
): Result<ReviewerJob | null, AppError> {
  if (row === null) return ok(null);
  const job = rowToReviewerJob(row);
  if (job === null) {
    return err(
      new AppError("Stored reviewer job is malformed", "DATABASE_ERROR", 500, {
        operation,
        id: row.id,
      }),
    );
  }
  return ok(job);
}

/**
 * The INSERT for a new job, to run in the same batch as its run's verdict
 * (`finalizeEvaluationRun`). It lands only while the change is still
 * `evaluating` on `runId`, the guard `change-evaluation.ts` calls SAME_RUN, so
 * it must come before the batch's UPDATE that moves the change on. A run
 * superseded while it evaluated then leaves no job behind.
 *
 * A second insert for the same (change, run, reviewer) does nothing, so a
 * redelivered run cannot fail its batch on the UNIQUE constraint. The
 * statement's change count says whether it landed.
 */
export function insertReviewerJobStatement(
  db: D1Database,
  args: NewReviewerJob,
): { statement: D1PreparedStatement; job: ReviewerJob } {
  const now = args.now ?? new Date().toISOString();
  const job: ReviewerJob = {
    id: newId("rvj"),
    changeId: args.changeId,
    runId: args.runId,
    reviewer: args.reviewer,
    evaluatedSha: args.evaluatedSha,
    mergeBaseSha: args.mergeBaseSha,
    mode: args.mode,
    status: "queued",
    attempts: 0,
    policy: args.policy,
    deadlineAt: args.deadlineAt,
    createdAt: now,
  };
  if (args.gate !== undefined) job.gate = args.gate;
  if (args.placeholderEvalRunId !== undefined) job.placeholderEvalRunId = args.placeholderEvalRunId;
  if (args.actorUserId !== undefined) job.actorUserId = args.actorUserId;
  const statement = db
    .prepare(
      `INSERT INTO reviewer_jobs (id, change_id, run_id, reviewer, evaluated_sha, merge_base_sha, mode, status, attempts, policy, gate, placeholder_eval_run_id, actor_user_id, deadline_at, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM changes WHERE id = ? AND eval_run_id = ? AND status = 'evaluating')
       ON CONFLICT (change_id, run_id, reviewer) DO NOTHING`,
    )
    .bind(
      job.id,
      job.changeId,
      job.runId,
      job.reviewer,
      job.evaluatedSha,
      job.mergeBaseSha,
      job.mode,
      JSON.stringify(job.policy),
      job.gate ?? null,
      job.placeholderEvalRunId ?? null,
      job.actorUserId ?? null,
      job.deadlineAt,
      job.createdAt,
      job.changeId,
      job.runId,
    );
  return { statement, job };
}

/**
 * The UPDATE that supersedes a change's open jobs from earlier runs, to run in
 * the same batch as the write that moved the change onto `currentRunId`, and
 * after it (`beginEvaluationRun`). Guarded on the change being on that run, so
 * a write that did not apply (a terminal change) supersedes nothing.
 */
export function supersedeReviewerJobsStatement(
  db: D1Database,
  args: { changeId: string; currentRunId: string; now?: string },
): D1PreparedStatement {
  const now = args.now ?? new Date().toISOString();
  return db
    .prepare(
      `UPDATE reviewer_jobs SET status = 'superseded', finished_at = ?, reason = ?
       WHERE change_id = ? AND run_id <> ? AND ${OPEN}
         AND EXISTS (SELECT 1 FROM changes WHERE id = ? AND eval_run_id = ?)`,
    )
    .bind(
      now,
      REVIEWER_JOB_SUPERSEDED_REASON,
      args.changeId,
      args.currentRunId,
      args.changeId,
      args.currentRunId,
    );
}

/** Insert a job on its own, guarded as {@link insertReviewerJobStatement} is. */
export async function createReviewerJob(
  db: D1Database,
  logger: Logger,
  args: NewReviewerJob,
): Promise<Result<{ created: boolean; job: ReviewerJob }, AppError>> {
  try {
    const { statement, job } = insertReviewerJobStatement(db, args);
    const result = await statement.run();
    const created = (result.meta?.changes ?? 0) > 0;
    logger.debug("Reviewer job insert", { jobId: job.id, changeId: job.changeId, created });
    return ok({ created, job });
  } catch (error) {
    const appError = dbError(error, "createReviewerJob");
    logger.error("Failed to create reviewer job", appError, { changeId: args.changeId });
    return err(appError);
  }
}

export async function getReviewerJob(
  db: D1Database,
  logger: Logger,
  id: string,
): Promise<Result<ReviewerJob | null, AppError>> {
  try {
    const row = await db
      .prepare("SELECT * FROM reviewer_jobs WHERE id = ?")
      .bind(id)
      .first<ReviewerJobRow>();
    return oneJob(row, "getReviewerJob");
  } catch (error) {
    const appError = dbError(error, "getReviewerJob");
    logger.error("Failed to read reviewer job", appError, { id });
    return err(appError);
  }
}

/**
 * Count a consumer's start of a job. Refused (`applied: false`) once the job
 * has finished or been superseded. `started_at` keeps the first start, which
 * is when the review has been in progress since.
 *
 * With `leaseMs`, a job another invocation started less than that long ago is
 * refused too: a redelivered or re-sent message must not start a second review
 * of the same job while the first is still running, and pay for it twice. A
 * start older than the lease is one whose worker is gone, and may be taken
 * over. `started_at` then records the latest start, which the lease is
 * measured from.
 */
export async function markReviewerJobRunning(
  db: D1Database,
  logger: Logger,
  args: { id: string; now?: string; leaseMs?: number },
): Promise<Result<{ applied: boolean }, AppError>> {
  const now = args.now ?? new Date().toISOString();
  try {
    const statement =
      args.leaseMs === undefined
        ? db
            .prepare(
              `UPDATE reviewer_jobs SET status = 'running', attempts = attempts + 1, started_at = COALESCE(started_at, ?) WHERE id = ? AND ${OPEN}`,
            )
            .bind(now, args.id)
        : db
            .prepare(
              `UPDATE reviewer_jobs SET status = 'running', attempts = attempts + 1, started_at = ?
               WHERE id = ? AND (status = 'queued' OR (status = 'running' AND (started_at IS NULL OR started_at < ?)))`,
            )
            .bind(now, args.id, new Date(Date.parse(now) - args.leaseMs).toISOString());
    const result = await statement.run();
    return ok({ applied: (result.meta?.changes ?? 0) > 0 });
  } catch (error) {
    const appError = dbError(error, "markReviewerJobRunning");
    logger.error("Failed to mark reviewer job running", appError, { id: args.id });
    return err(appError);
  }
}

/**
 * Let go of a start that ended without completing the job: back to `queued`,
 * but only if the start is still the one made at `startedAt`, so a delivery
 * that has since taken the job over keeps it. Best-effort: a release that
 * fails leaves the job to its lease and, past its deadline, the sweep.
 */
export async function releaseReviewerJob(
  db: D1Database,
  logger: Logger,
  args: { id: string; startedAt: string },
): Promise<void> {
  try {
    await db
      .prepare(
        "UPDATE reviewer_jobs SET status = 'queued' WHERE id = ? AND status = 'running' AND started_at = ?",
      )
      .bind(args.id, args.startedAt)
      .run();
  } catch (error) {
    logger.warn("Could not release a reviewer job for its retry", {
      id: args.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * The UPDATE that finishes an open job, for a caller that batches it with the
 * writes the finish stands for (`completeReviewerJob`). A job already finished
 * or superseded is left alone. With `whileEvaluating`, only while the change is
 * still `evaluating` on that run, so a blocking job finishes with the verdict
 * it completes or not at all; it must then come before the batch's UPDATE that
 * moves the change on.
 */
export function finishReviewerJobStatement(
  db: D1Database,
  args: {
    id: string;
    status: "done" | "failed" | "superseded";
    reason?: string;
    now: string;
    /** Only while the job is running under the claim that started at this time. */
    startedAt?: string;
    whileEvaluating?: { changeId: string; runId: string };
  },
): D1PreparedStatement {
  const guard = args.whileEvaluating;
  return db
    .prepare(
      `UPDATE reviewer_jobs SET status = ?, finished_at = ?, reason = ? WHERE id = ? AND ${
        args.startedAt !== undefined ? "status = 'running' AND started_at = ?" : OPEN
      }${
        guard !== undefined
          ? " AND EXISTS (SELECT 1 FROM changes WHERE id = ? AND eval_run_id = ? AND status = 'evaluating')"
          : ""
      }`,
    )
    .bind(
      args.status,
      args.now,
      args.reason ?? null,
      args.id,
      ...(args.startedAt !== undefined ? [args.startedAt] : []),
      ...(guard !== undefined ? [guard.changeId, guard.runId] : []),
    );
}

/** Finish an open job. Refused (`applied: false`) for one already finished or superseded. */
export async function finishReviewerJob(
  db: D1Database,
  logger: Logger,
  args: { id: string; status: "done" | "failed" | "superseded"; reason?: string; now?: string },
): Promise<Result<{ applied: boolean }, AppError>> {
  const now = args.now ?? new Date().toISOString();
  try {
    const result = await finishReviewerJobStatement(db, { ...args, now }).run();
    const applied = (result.meta?.changes ?? 0) > 0;
    logger.debug("Reviewer job finished", { id: args.id, status: args.status, applied });
    return ok({ applied });
  } catch (error) {
    const appError = dbError(error, "finishReviewerJob");
    logger.error("Failed to finish reviewer job", appError, { id: args.id });
    return err(appError);
  }
}

/**
 * The open job for a change's run, if any: the oldest one, or the given
 * reviewer's.
 */
export async function findOpenReviewerJob(
  db: D1Database,
  logger: Logger,
  args: { changeId: string; runId: string; reviewer?: ReviewerKind },
): Promise<Result<ReviewerJob | null, AppError>> {
  try {
    const byReviewer = args.reviewer !== undefined ? " AND reviewer = ?" : "";
    const row = await db
      .prepare(
        `SELECT * FROM reviewer_jobs WHERE change_id = ? AND run_id = ? AND ${OPEN}${byReviewer} ORDER BY created_at ASC, id ASC LIMIT 1`,
      )
      .bind(args.changeId, args.runId, ...(args.reviewer !== undefined ? [args.reviewer] : []))
      .first<ReviewerJobRow>();
    return oneJob(row, "findOpenReviewerJob");
  } catch (error) {
    const appError = dbError(error, "findOpenReviewerJob");
    logger.error("Failed to find open reviewer job", appError, { changeId: args.changeId });
    return err(appError);
  }
}

/**
 * Open jobs past their deadline, oldest deadline first, for the sweep to fail.
 * A row this code cannot read is logged and left out, so one bad row cannot
 * stop the sweep from failing the rest.
 */
export async function listOverdueReviewerJobs(
  db: D1Database,
  logger: Logger,
  args: { now?: string; limit: number },
): Promise<Result<ReviewerJob[], AppError>> {
  const now = args.now ?? new Date().toISOString();
  try {
    const rows = await db
      .prepare(
        `SELECT * FROM reviewer_jobs WHERE ${OPEN} AND deadline_at < ? ORDER BY deadline_at ASC LIMIT ?`,
      )
      .bind(now, args.limit)
      .all<ReviewerJobRow>();
    const jobs: ReviewerJob[] = [];
    for (const row of rows.results ?? []) {
      const job = rowToReviewerJob(row);
      if (job === null) {
        logger.warn("Skipping a malformed reviewer job", { id: row.id });
        continue;
      }
      jobs.push(job);
    }
    return ok(jobs);
  } catch (error) {
    const appError = dbError(error, "listOverdueReviewerJobs");
    logger.error("Failed to list overdue reviewer jobs", appError);
    return err(appError);
  }
}

/**
 * Give an open job that never reported back another go: count the attempt and
 * move its deadline, so the message the sweep sends again is not refused as
 * overdue, and back to `queued`, so the re-sent message may start it (the
 * worker that last started it is long gone by its deadline). Conditional on
 * the attempts the sweep read, so two sweeps that overlap send it once.
 */
export async function rescheduleReviewerJob(
  db: D1Database,
  logger: Logger,
  args: { id: string; attempts: number; deadlineAt: string },
): Promise<Result<{ applied: boolean }, AppError>> {
  try {
    const result = await db
      .prepare(
        `UPDATE reviewer_jobs SET status = 'queued', attempts = attempts + 1, deadline_at = ? WHERE id = ? AND attempts = ? AND ${OPEN}`,
      )
      .bind(args.deadlineAt, args.id, args.attempts)
      .run();
    return ok({ applied: (result.meta?.changes ?? 0) > 0 });
  } catch (error) {
    const appError = dbError(error, "rescheduleReviewerJob");
    logger.error("Failed to reschedule reviewer job", appError, { id: args.id });
    return err(appError);
  }
}

/**
 * The AI review as a job of its own (SI-33): what runs an `llm` review after
 * its evaluation's fast gates, and the one way such a job finishes.
 *
 * With `ASYNC_REVIEW` set, a queued evaluation records its verdict with a
 * pending `llm` row and a `reviewer_jobs` row in the same batch, then sends a
 * `review.run` message. {@link runReviewJob} picks that up, checks the job is
 * still worth running (open, before its deadline, for the run the change is on,
 * on the commits that run evaluated), runs the reviewer and hands the result to
 * {@link completeReviewerJob}, which fills the pending row, updates the
 * change's score and reason (never whether it passed, never its status), and
 * reports to GitHub again. {@link sweepOverdueReviewerJobs} gives a job whose
 * message was lost one more go, then completes it as incomplete, so a pending
 * row never stays pending.
 *
 * With `ASYNC_REVIEW=all` a blocking review runs the same way, but nothing is
 * recorded before it lands: the change stays `evaluating` on its run, and the
 * job holds the fast gates' results (`gate`). Its completion records the
 * verdict the inline run would have (`finishBlockingReview`); a review that
 * cannot run, or never reports back, fails the change closed, as an inline
 * review that timed out does. So a blocking change never stays `evaluating`.
 */
import { MAX_ASYNC_REVIEW_TIMEOUT_MS } from "../evaluation/limits";
import type { Reviewer, ReviewerKind } from "../evaluation/reviewer";
import type { EvalPolicy, EvalResult } from "../evaluation/types";
import { reportStandingVerdict } from "../github/report-standing";
import { buildEvaluationReport, roundOfRun } from "../github/sync";
import { TERMINAL_CHANGE_STATUSES } from "../storage/change-evaluation";
import { getChange } from "../storage/changes";
import { recordCosts, resolveBillingSubject } from "../storage/costs";
import {
  type EvalRun,
  evalRunCostColumns,
  evalRunInlineReviewColumn,
  listEvalRuns,
  serializeOutcome,
  serializeReview,
} from "../storage/eval-runs";
import { nativeReviewFiles } from "../storage/native-reads";
import { projectForChange } from "../storage/project-for-change";
import {
  finishReviewerJob,
  finishReviewerJobStatement,
  getReviewerJob,
  listOverdueReviewerJobs,
  markReviewerJobRunning,
  OPEN_REVIEWER_JOB_STATUSES,
  REVIEWER_JOB_SUPERSEDED_REASON,
  type ReviewerJob,
  releaseReviewerJob,
  rescheduleReviewerJob,
} from "../storage/reviewer-jobs";
import { getWorkspace } from "../storage/state";
import type { Change, Env, ProjectEntry, RunReviewMessage } from "../types";
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";
import {
  billingContextFor,
  buildEvaluators,
  changeIntent,
  combineVerdict,
  DEFAULT_EVALUATOR_DEADLINE_MS,
  EVALUATOR_DEADLINE_GRACE_MS,
  type EvaluationRun,
  evaluatorDeadlineMs,
  PERMANENT_DIFF_CODES,
  runEvaluators,
  workspaceDiff,
} from "./change-flow";
import { recordReviewFinished } from "./change-notifications";
import { finishBlockingReview } from "./evaluation-run";
import {
  incrementalReviewPolicy,
  loadPriorReview,
  type PlannedReview,
  planIncrementalReview,
  reviewIdentity,
  stampReviews,
  withBase,
  withCarriedChecks,
} from "./incremental-review";

/** A job that could not run. `permanent` decides whether the consumer redelivers it. */
export class ReviewJobError extends AppError {
  constructor(
    message: string,
    code: string,
    public readonly permanent: boolean,
  ) {
    super(message, code, permanent ? 400 : 500);
    this.name = "ReviewJobError";
  }
}

function transient(error: AppError | Error): ReviewJobError {
  return new ReviewJobError(
    error.message,
    error instanceof AppError ? error.code : "INTERNAL_ERROR",
    false,
  );
}

/**
 * Time a job may wait for its message on top of the review's own budget: a
 * busy queue, and the consumer's retries with their delay. Past it the job is
 * completed as incomplete rather than started late.
 */
export const REVIEW_JOB_START_ALLOWANCE_MS = 10 * 60_000;

/** How long past its deadline the sweep waits before it acts on an open job. */
export const REVIEW_JOB_SWEEP_GRACE_MS = 5 * 60_000;

/** Starts (consumer deliveries and sweep re-sends) a job gets before it is completed as incomplete. */
export const MAX_REVIEW_JOB_ATTEMPTS = 2;

const SWEEP_BATCH_LIMIT = 25;

/** Why a job ended without a review, as its reason and the pending row's say. */
export const REVIEW_JOB_DETAIL = {
  deadline: "the AI review ran past its deadline",
  superseded: "superseded by a newer evaluation",
  moved: "the workspace moved before the review ran; re-evaluate",
  closed: "the change was closed before the review ran",
  lost: "the AI review never reported back",
} as const;

/**
 * The platform AI review as a reviewer: the `llm` evaluator built and run
 * exactly as the inline evaluation builds and runs it, under the same deadline,
 * so a review that errors or overruns is recorded the same way.
 */
export const llmReviewer: Reviewer = {
  kind: "llm",
  evaluatorType: "llm",
  // The operator's job budget when one is set, else the inline budget.
  budgetMs(policy, env) {
    const configured = asyncReviewTimeoutMs(env);
    if (configured !== undefined) return configured;
    const entry = policy.evaluators.find((cfg) => cfg.type === "llm");
    return entry !== undefined ? evaluatorDeadlineMs(entry) : DEFAULT_EVALUATOR_DEADLINE_MS;
  },
  async run(input) {
    const { env, logger, project, diff } = input;
    // The job's deadline is absolute: a review that starts late gets only what
    // is left of it, so it has stopped before the overdue sweep can act on the
    // job (the sweep waits a grace period past the deadline).
    const remainingMs = input.deadline - Date.now();
    if (remainingMs <= 0) {
      return { status: "finished", result: incompleteReview(REVIEW_JOB_DETAIL.deadline) };
    }
    const policy = withJobBudget(input.policy, env, remainingMs);
    const reviewOnly: EvalPolicy = {
      ...policy,
      evaluators: policy.evaluators.filter((cfg) => cfg.type === "llm"),
    };
    // `buildEvaluators` always adds the secret scan, which already ran.
    const built = (await buildEvaluators(env, reviewOnly, project, logger))
      .filter(({ type }) => type === "llm")
      .map((entry) => ({
        ...entry,
        deadlineMs: Math.min(entry.deadlineMs ?? DEFAULT_EVALUATOR_DEADLINE_MS, remainingMs),
      }));
    const [run] = await runEvaluators(built, diff, policy, logger, {
      baseSha: input.mergeBaseSha,
      ...(input.billing !== undefined ? { billing: input.billing } : {}),
      ...(input.change !== undefined ? { change: input.change } : {}),
      files: nativeReviewFiles(env.ARTIFACTS, input.workspaceRemote, input.evaluatedSha, logger),
      ...(input.incrementalReview !== undefined
        ? { incrementalReview: input.incrementalReview }
        : {}),
    });
    return {
      status: "finished",
      result: run?.result ?? incompleteReview("the policy no longer has an AI review"),
    };
  },
};

/**
 * `ASYNC_REVIEW_TIMEOUT_MS` as a budget: a positive whole number of
 * milliseconds, at most {@link MAX_ASYNC_REVIEW_TIMEOUT_MS}; undefined when
 * unset or unusable, so jobs keep the inline budget.
 */
export function asyncReviewTimeoutMs(
  env: Pick<Env, "ASYNC_REVIEW_TIMEOUT_MS">,
): number | undefined {
  // String() as well: a var written unquoted in wrangler.toml arrives as a number.
  const raw = String(env.ASYNC_REVIEW_TIMEOUT_MS ?? "").trim();
  if (!/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) return undefined;
  return Math.min(MAX_ASYNC_REVIEW_TIMEOUT_MS, value);
}

/**
 * The policy a job's review runs under: with an operator budget, each `llm`
 * entry carries what is left of it (`jobBudgetMs`), less the grace the outer
 * deadline adds, so the review's own deadline, its per-call timeout when the
 * policy sets none, and the provider's transport timeout all follow the job's
 * budget rather than the inline one. Without one, the policy as stored.
 */
function withJobBudget(
  policy: EvalPolicy,
  env: Pick<Env, "ASYNC_REVIEW_TIMEOUT_MS">,
  remainingMs: number,
): EvalPolicy {
  const budget = asyncReviewTimeoutMs(env);
  if (budget === undefined) return policy;
  const jobBudgetMs = Math.max(1, Math.min(budget, remainingMs) - EVALUATOR_DEADLINE_GRACE_MS);
  return {
    ...policy,
    evaluators: policy.evaluators.map((cfg) =>
      cfg.type === "llm" ? { ...cfg, jobBudgetMs } : cfg,
    ),
  };
}

function reviewerFor(kind: ReviewerKind): Reviewer | undefined {
  return kind === "llm" ? llmReviewer : undefined;
}

/** When a job made now must have answered by. */
export function reviewJobDeadline(
  env: Pick<Env, "ASYNC_REVIEW_TIMEOUT_MS">,
  policy: EvalPolicy,
  now: number = Date.now(),
): string {
  return new Date(
    now + llmReviewer.budgetMs(policy, env) + REVIEW_JOB_START_ALLOWANCE_MS,
  ).toISOString();
}

/**
 * How long, in whole minutes rounded up, a job's AI review may take: the same
 * budget its deadline is built from, so `ASYNC_REVIEW_TIMEOUT_MS` when set and
 * usable, else the inline budget a job falls back to. The change page tells a
 * signed-in viewer waiting on the review this (SI-273).
 */
export function reviewJobBudgetMinutes(
  env: Pick<Env, "ASYNC_REVIEW_TIMEOUT_MS">,
  policy: EvalPolicy,
): number {
  return Math.max(1, Math.ceil(llmReviewer.budgetMs(policy, env) / 60_000));
}

/**
 * The policy as a job stores it: without a webhook entry's deprecated literal
 * `secret`, which no reviewer reads and which must not be copied into another
 * table. The review prompt strips it anyway (`sanitizePolicy`).
 */
export function storablePolicy(policy: EvalPolicy): EvalPolicy {
  return {
    ...policy,
    evaluators: policy.evaluators.map((cfg) => {
      if (cfg.type !== "webhook" || cfg.secret === undefined) return cfg;
      const { secret: _secret, ...rest } = cfg;
      return rest;
    }),
  };
}

/** The result recorded for a review that never ran, or never reported back. */
export function incompleteReview(detail: string): EvalResult {
  return {
    score: 0,
    passed: false,
    reason: `AI review could not run: ${detail}.`,
    incomplete: { unreviewed: [] },
  };
}

/** A stored row as the result it was written from, for recombining a verdict. */
function storedResult(run: EvalRun): EvalResult {
  const { outcome } = run;
  return {
    score: run.score,
    passed: run.passed,
    reason: run.reason,
    ...(run.issues !== undefined ? { issues: run.issues } : {}),
    ...(run.review !== undefined ? { review: run.review } : {}),
    ...(run.inlineReview !== undefined ? { inlineReview: run.inlineReview } : {}),
    ...(outcome?.advisory ? { advisory: { verdictPassed: outcome.kind === "would_pass" } } : {}),
    ...(outcome?.kind === "incomplete"
      ? { incomplete: { unreviewed: outcome.unreviewed ?? [] } }
      : {}),
    ...(outcome?.kind === "pending" ? { pending: true as const } : {}),
  };
}

/**
 * The UPDATE that fills a job's pending row, only while it is still pending
 * and the job is in the state `jobGuard` names.
 */
function fillPlaceholderStatement(
  db: D1Database,
  job: ReviewerJob,
  result: EvalResult,
  jobGuard: string,
  guardBinds: string[] = [],
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE eval_runs SET score = ?, passed = ?, reason = ?, issues = ?, llm_tokens = ?, llm_tokens_estimated = ?, usd_micros = ?, llm_model = ?, review = ?, inline_review = ?, outcome = ?
       WHERE id = ? AND change_id = ? AND json_extract(outcome, '$.kind') = 'pending'
         AND EXISTS (SELECT 1 FROM reviewer_jobs WHERE id = ? AND ${jobGuard})`,
    )
    .bind(
      result.score,
      result.passed ? 1 : 0,
      result.reason,
      result.issues !== undefined ? JSON.stringify(result.issues) : null,
      ...evalRunCostColumns(result),
      serializeReview(result),
      evalRunInlineReviewColumn(result),
      serializeOutcome(llmReviewer.evaluatorType, result),
      job.placeholderEvalRunId ?? null,
      job.changeId,
      job.id,
      ...guardBinds,
    );
}

/**
 * The key a reviewer job's review cost is recorded under (SI-130): the job and
 * the claim that ran the review, so the rows say which job and which run of it
 * they came from, and one review's cost is never counted twice.
 */
export function reviewerJobCostKey(jobId: string, claimedAt: string | undefined): string {
  return `reviewer_job:${jobId}:${claimedAt ?? "unclaimed"}`;
}

/**
 * Finish a reviewer job: the one way a job ends, whether its review ran
 * (`result`) or not (`failure`, the plain-words reason).
 *
 * The review's costs are recorded first, whatever follows: the spend happened.
 * They are keyed by the job and its claim ({@link reviewerJobCostKey}), so a
 * completion retried with the same review records them once.
 * A job whose run the change has moved past is marked superseded and its
 * pending row says so. Otherwise, in one batch, the pending row is filled with
 * the review as the inline path would have stored it, the job is finished, and
 * the change's score and reason are recomputed from the round's stored rows.
 * Whether the change passed, and its status, are never touched: an advisory
 * review cannot change either. Then the pull request is reported to again.
 * A blocking job instead completes its run's verdict ({@link completeBlockingJob}).
 */
export async function completeReviewerJob(
  env: Env,
  logger: Logger,
  args: {
    jobId: string;
    result?: EvalResult;
    failure?: string;
    /**
     * When the invocation completing the job holds its claim: the claim's
     * start. The finish then applies only while the job is still running under
     * that claim, so an invocation that overran its lease and was taken over
     * cannot finish the job over the one that took it.
     */
    claimedAt?: string;
    /**
     * Blocking only: the run's diff, as the job read it at the commits the run
     * evaluated; null when it is known not to be (the workspace moved). Left
     * out, it is read again here.
     */
    diff?: string | null;
    /**
     * How the review was planned (SI-219): the change's last review as the job
     * read it, and the incremental review it ran, or null for a full one. Left
     * out, the last review is read again and the review counts as full.
     */
    planned?: PlannedReview;
    waitUntil?: (promise: Promise<unknown>) => void;
  },
): Promise<Result<{ applied: boolean }, AppError>> {
  const { jobId, waitUntil } = args;
  const log = logger.child ? logger.child({ reviewerJobId: jobId }) : logger;
  const read = await getReviewerJob(env.DB, log, jobId);
  if (!read.success) return read;
  const job = read.data;
  if (job === null) return ok({ applied: false });
  if (job.mode === "advisory" && job.placeholderEvalRunId === undefined) {
    log.warn("Reviewer job has no pending row to fill", { mode: job.mode });
    return ok({ applied: false });
  }

  const changeRead = await getChange(env.DB, log, job.changeId);
  if (!changeRead.success) {
    if (changeRead.error.code !== "NOT_FOUND") return changeRead;
    const finished = await finishReviewerJob(env.DB, log, {
      id: jobId,
      status: "failed",
      reason: "The change no longer exists.",
    });
    return finished.success ? ok({ applied: false }) : finished;
  }
  const change = changeRead.data;
  const projectRead = await projectForChange(env.STATE, change, log);
  // A project that is gone has no one to bill or report to. Any other failure
  // to read it is transient: completing now would skip the review's cost and
  // its report for good, so the job is left open to be retried.
  if (!projectRead.success && projectRead.error.code !== "NOT_FOUND") return projectRead;
  const project: ProjectEntry | undefined = projectRead.success ? projectRead.data : undefined;

  const costs = args.result?.costs ?? [];
  if (costs.length > 0 && project !== undefined) {
    const billingSubject = await resolveBillingSubject(env.DB, log, project);
    await recordCosts(
      env.DB,
      log,
      {
        project: change.project,
        projectId: change.projectId ?? project.id,
        changeId: change.id,
        workspace: change.workspace,
        ...(billingSubject ?? {}),
        // One review is one claim's run of the job: completing it again with
        // the same result (a retry after the finishing write below failed)
        // records nothing more, while a takeover or a redelivery that reviews
        // again holds a new claim and records its own spend.
        idempotencyKey: reviewerJobCostKey(jobId, args.claimedAt),
        notify: {
          env,
          ...(job.actorUserId !== undefined ? { actorUserId: job.actorUserId } : {}),
          ...(waitUntil !== undefined ? { waitUntil } : {}),
        },
      },
      costs,
    );
  }

  const now = new Date().toISOString();
  if (job.mode === "blocking") {
    return completeBlockingJob(env, log, { job, change, project, now, ...args });
  }
  // The policy's inline-review setting and the advisory rewrite, as
  // `combineVerdict` applies them to an inline review.
  const asStored = (result: EvalResult): EvalResult =>
    combineVerdict([{ evaluatorType: "llm", result }], job.policy, log).evalRuns[0]?.result ??
    result;

  let status = job.status;
  if (OPEN_REVIEWER_JOB_STATUSES.includes(status) && change.evalRunId !== job.runId) {
    const superseded = await finishReviewerJob(env.DB, log, {
      id: jobId,
      status: "superseded",
      reason: "Superseded by a newer evaluation run.",
      now,
    });
    if (!superseded.success) return superseded;
    status = "superseded";
  }
  if (status === "superseded") {
    try {
      await fillPlaceholderStatement(
        env.DB,
        job,
        asStored(incompleteReview(REVIEW_JOB_DETAIL.superseded)),
        "status = 'superseded'",
      ).run();
    } catch (error) {
      return err(dbErr(error));
    }
    log.info("Reviewer job superseded; its pending row says so");
    return ok({ applied: false });
  }
  if (!OPEN_REVIEWER_JOB_STATUSES.includes(status)) return ok({ applied: false });

  // Stamped with the commits it read, as the inline path stamps a review,
  // against the plan the job ran (SI-219).
  // A job that planned keeps the prior it planned with, even none: another
  // push's review can land before this one completes, and stamping this job's
  // older commit against that newer review would break the chain later plans
  // read.
  const prior = args.planned ? args.planned.prior : await loadPriorReview(env.DB, log, change.id);
  const review = args.failure !== undefined ? incompleteReview(args.failure) : args.result;
  if (review === undefined) return err(new AppError("No review result", "INTERNAL_ERROR", 500));
  const stamped = stampReviews([{ evaluatorType: "llm", result: review }], {
    tipSha: job.evaluatedSha,
    prior,
    incremental: args.failure !== undefined ? null : (args.planned?.incremental ?? null),
    // The words the review read, when this job ran it here; a review that
    // reports back from elsewhere is stamped with the change as it stands.
    identity: await withBase(
      reviewIdentity(job.policy),
      job.mergeBaseSha,
      args.planned?.intent
        ? args.planned.intent.change
        : changeIntent({ title: change.title, description: change.description }),
    ),
  });

  const stored = await listEvalRuns(env.DB, log, change.id);
  if (!stored.success) return err(dbErr(stored.error));
  const round = stored.data.filter((run) => roundOfRun(run.roundId, job.runId));
  const placeholderIndex = round.findIndex((run) => run.id === job.placeholderEvalRunId);
  if (placeholderIndex < 0) {
    const finished = await finishReviewerJob(env.DB, log, {
      id: jobId,
      status: "failed",
      reason: "The pending AI review row is missing.",
    });
    return finished.success ? ok({ applied: false }) : finished;
  }
  const runs: EvaluationRun[] = round.map((run, index) => ({
    evaluatorType: run.evaluatorType,
    result: index === placeholderIndex ? (stamped.runs[0]?.result ?? review) : storedResult(run),
  }));
  const combined = combineVerdict(runs, job.policy, log);
  const evalResult =
    stamped.note === ""
      ? combined.evalResult
      : { ...combined.evalResult, reason: `${combined.evalResult.reason} ${stamped.note}` };
  const filled = combined.evalRuns[placeholderIndex]?.result ?? review;

  const jobStatus = args.failure !== undefined ? "failed" : "done";
  const placeholders = TERMINAL_CHANGE_STATUSES.map(() => "?").join(", ");
  let applied: boolean;
  try {
    const results = await env.DB.batch([
      args.claimedAt !== undefined
        ? fillPlaceholderStatement(env.DB, job, filled, "status = 'running' AND started_at = ?", [
            args.claimedAt,
          ])
        : fillPlaceholderStatement(env.DB, job, filled, "status IN ('queued', 'running')"),
      finishReviewerJobStatement(env.DB, {
        id: jobId,
        status: jobStatus,
        ...(args.failure !== undefined ? { reason: args.failure } : {}),
        ...(args.claimedAt !== undefined ? { startedAt: args.claimedAt } : {}),
        now,
      }),
      // Only the score and reason, only while the change is still on this
      // run's verdict, and only with the finish above in this same batch.
      env.DB.prepare(
        `UPDATE changes SET eval_score = ?, eval_reason = ?
         WHERE id = ? AND eval_run_id = ? AND status <> 'evaluating' AND status NOT IN (${placeholders})
           AND EXISTS (SELECT 1 FROM reviewer_jobs WHERE id = ? AND status = ? AND finished_at = ?)`,
      ).bind(
        evalResult.score,
        evalResult.reason,
        change.id,
        job.runId,
        ...TERMINAL_CHANGE_STATUSES,
        jobId,
        jobStatus,
        now,
      ),
    ]);
    applied = (results[0]?.meta?.changes ?? 0) > 0;
  } catch (error) {
    return err(dbErr(error));
  }
  log.info("Reviewer job completed", {
    status: jobStatus,
    applied,
    score: evalResult.score,
    scope: reviewScope(stamped.runs[0]?.result),
  });
  if (!applied) return ok({ applied });
  // An advisory review lands after its run's `change.evaluated`, so the opt-in
  // email about blocking findings (SI-344) needs a nudge of its own, and only
  // when there is something to tell. Never throws, and sends nothing to anyone
  // who has not turned it on.
  if ((filled.review?.blocking?.length ?? 0) > 0) await recordReviewFinished(env, log, change);
  if (project === undefined) return ok({ applied });

  // Best-effort, as every report is. Again for the same run: the comment,
  // the status description and the inline findings held back while the
  // review was pending all follow the filled row.
  const report = reportStandingVerdict(env, log, {
    changeId: change.id,
    project,
    runId: job.runId,
    report: buildEvaluationReport(evalResult, combined.evalRuns, job.policy.absent === true),
  });
  if (waitUntil) waitUntil(report);
  else await report;
  return ok({ applied });
}

/**
 * A blocking job's end (SI-33): the verdict its run waits on, combined from
 * the fast gates and this review (or a review that could not run, which fails
 * the change closed, as an inline one that timed out does). A job whose run
 * the change has moved past is superseded and writes nothing: the newer run
 * decides. A change that left `evaluating` some other way (rejected) gets
 * nothing either.
 */
async function completeBlockingJob(
  env: Env,
  log: Logger,
  args: {
    job: ReviewerJob;
    change: Change;
    project: ProjectEntry | undefined;
    now: string;
    result?: EvalResult;
    failure?: string;
    claimedAt?: string;
    diff?: string | null;
    planned?: PlannedReview;
    waitUntil?: (promise: Promise<unknown>) => void;
  },
): Promise<Result<{ applied: boolean }, AppError>> {
  const { job, change, project, now } = args;
  if (!OPEN_REVIEWER_JOB_STATUSES.includes(job.status)) return ok({ applied: false });
  // An invocation that overran its lease and was taken over leaves the verdict
  // to the one that took the job. Checked on the job as just read, not in the
  // verdict's batch: both reviewed the same commits under the same policy, and
  // the run's own guard still lets only the first verdict land.
  if (
    args.claimedAt !== undefined &&
    (job.status !== "running" || job.startedAt !== args.claimedAt)
  ) {
    log.info("Blocking reviewer job was taken over; leaving its verdict to the new claim");
    return ok({ applied: false });
  }
  if (change.evalRunId !== job.runId || change.status !== "evaluating") {
    const superseded = change.evalRunId !== job.runId;
    const finished = await finishReviewerJob(env.DB, log, {
      id: job.id,
      status: superseded ? "superseded" : "failed",
      reason: superseded
        ? REVIEWER_JOB_SUPERSEDED_REASON
        : "The change left evaluation before its AI review landed.",
      now,
    });
    if (!finished.success) return finished;
    log.info("Blocking reviewer job ended without a verdict", { superseded });
    return ok({ applied: false });
  }
  const review = args.failure !== undefined ? incompleteReview(args.failure) : args.result;
  if (review === undefined) return err(new AppError("No review result", "INTERNAL_ERROR", 500));
  const diff =
    args.diff !== undefined
      ? args.diff
      : project !== undefined
        ? await evaluatedDiff(env, log, job, project, change.workspace)
        : null;
  const finished = await finishBlockingReview(env, log, {
    job,
    change,
    project,
    review,
    jobStatus: args.failure !== undefined ? "failed" : "done",
    ...(args.failure !== undefined ? { jobReason: args.failure } : {}),
    diff,
    now,
    // An incomplete review carries no review to stamp, so the plan only
    // keeps the prior it read (SI-219).
    ...(args.planned !== undefined ? { planned: args.planned } : {}),
    ...(args.waitUntil !== undefined ? { waitUntil: args.waitUntil } : {}),
  });
  if (finished.success) {
    log.info("Blocking reviewer job completed", {
      applied: finished.data.applied,
      failed: args.failure !== undefined,
      scope:
        args.failure !== undefined ? "none" : args.planned?.incremental ? "incremental" : "full",
    });
  }
  return finished;
}

/** The run's diff read again, or null unless it is still the one at the job's commits. */
async function evaluatedDiff(
  env: Env,
  log: Logger,
  job: ReviewerJob,
  project: ProjectEntry,
  workspace: string,
): Promise<string | null> {
  try {
    const read = await getWorkspace(env.STATE, project.id, workspace, log);
    if (!read.success) return null;
    const diff = await workspaceDiff(env, log, { project, workspaceRemote: read.data.remote });
    if (!diff.success) return null;
    const same =
      diff.data.workspaceOid === job.evaluatedSha && diff.data.mergeBaseOid === job.mergeBaseSha;
    return same ? diff.data.diff : null;
  } catch (error) {
    log.warn("Could not read the run's diff again", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** What a finished review read, for the job's log line (SI-219). */
function reviewScope(result: EvalResult | undefined): "full" | "incremental" | "none" {
  return result?.review?.scope ?? "none";
}

function dbErr(error: unknown): AppError {
  return error instanceof AppError
    ? error
    : new AppError(error instanceof Error ? error.message : String(error), "DATABASE_ERROR", 500);
}

/**
 * Run one reviewer job, if it is still worth running, and complete it. A
 * transient failure is returned for the consumer to redeliver; a job that can
 * no longer run usefully is completed as incomplete here.
 */
export async function runReviewJob(
  env: Env,
  logger: Logger,
  args: { jobId: string },
  options: { waitUntil?: (promise: Promise<unknown>) => void } = {},
): Promise<Result<void, ReviewJobError>> {
  const { jobId } = args;
  const log = logger.child ? logger.child({ reviewerJobId: jobId }) : logger;
  const complete = async (fields: {
    result?: EvalResult;
    failure?: string;
    claimedAt?: string;
    diff?: string | null;
    planned?: PlannedReview;
  }) => {
    const done = await completeReviewerJob(env, log, { jobId, ...fields, ...options });
    return done.success ? ok(undefined) : err(transient(done.error));
  };

  const read = await getReviewerJob(env.DB, log, jobId);
  if (!read.success) return err(transient(read.error));
  const job = read.data;
  if (job === null) return ok(undefined);
  // A job superseded before it ran still has a pending row to settle.
  if (job.status === "superseded") return complete({ failure: REVIEW_JOB_DETAIL.superseded });
  if (!OPEN_REVIEWER_JOB_STATUSES.includes(job.status)) return ok(undefined);
  const reviewer = reviewerFor(job.reviewer);
  if (reviewer === undefined) {
    return complete({ failure: `no ${job.reviewer} reviewer is available` });
  }
  const leaseMs = reviewer.budgetMs(job.policy, env);
  if (Date.parse(job.deadlineAt) <= Date.now()) {
    // A delivery still inside its lease stops at the deadline and finishes
    // the job itself; the sweep settles it if that delivery never reports.
    const startedAt = job.startedAt !== undefined ? Date.parse(job.startedAt) : Number.NaN;
    if (job.status === "running" && startedAt + leaseMs > Date.now()) {
      log.info("Reviewer job past its deadline but still held; leaving it to its holder");
      return ok(undefined);
    }
    return complete({ failure: REVIEW_JOB_DETAIL.deadline });
  }

  const claimedAt = new Date().toISOString();
  const started = await markReviewerJobRunning(env.DB, log, {
    id: jobId,
    now: claimedAt,
    leaseMs,
  });
  if (!started.success) return err(transient(started.error));
  if (!started.data.applied) {
    const again = await getReviewerJob(env.DB, log, jobId);
    if (!again.success) return err(transient(again.error));
    // Another delivery of the same job is running it: leave it to that one
    // (or to the sweep, once the job is overdue) rather than review it twice.
    if (again.data?.status === "running") {
      log.info("Reviewer job already running elsewhere; not starting it again");
      return ok(undefined);
    }
    // Let go by a delivery that failed between the two reads: still open, so
    // retry it rather than settle it.
    if (again.data?.status === "queued") {
      return err(
        transient(new AppError("The reviewer job was released while starting it", "CONFLICT", 409)),
      );
    }
    // Finished or superseded since it was read: settle whichever it is.
    return complete({ failure: REVIEW_JOB_DETAIL.superseded });
  }

  // From here the job is this delivery's. If it fails before it completes,
  // the claim is let go, so the redelivery that retries it may start it
  // again instead of being refused as a second review of a running job.
  const reviewClaimed = async (): Promise<Result<void, ReviewJobError>> => {
    const changeRead = await getChange(env.DB, log, job.changeId);
    if (!changeRead.success) {
      if (changeRead.error.code === "NOT_FOUND")
        return complete({ claimedAt, failure: "the change is gone" });
      return err(transient(changeRead.error));
    }
    const change = changeRead.data;
    // Before any spend: a run the change has moved past is not reviewed.
    if (change.evalRunId !== job.runId)
      return complete({ claimedAt, failure: REVIEW_JOB_DETAIL.superseded });
    // A blocking job's change waits in `evaluating`; anywhere else it was
    // decided some other way.
    if (
      job.mode === "blocking"
        ? change.status !== "evaluating"
        : TERMINAL_CHANGE_STATUSES.includes(change.status)
    ) {
      return complete({ claimedAt, failure: REVIEW_JOB_DETAIL.closed });
    }

    const projectRead = await projectForChange(env.STATE, change, log);
    if (!projectRead.success) {
      return err(
        projectRead.error.code === "NOT_FOUND"
          ? new ReviewJobError("Project no longer exists", "NOT_FOUND", true)
          : transient(projectRead.error),
      );
    }
    const project = projectRead.data;
    const workspaceRead = await getWorkspace(env.STATE, project.id, change.workspace, log);
    if (!workspaceRead.success) {
      return err(
        workspaceRead.error.code === "NOT_FOUND"
          ? new ReviewJobError(
              `Workspace '${change.workspace}' no longer exists`,
              "NOT_FOUND",
              true,
            )
          : transient(workspaceRead.error),
      );
    }
    const workspaceRemote = workspaceRead.data.remote;

    // The diff is read from the current tips, so it is only this run's diff if
    // neither end has moved since the run evaluated it.
    const diff = await workspaceDiff(env, log, { project, workspaceRemote });
    if (!diff.success) {
      const { message, code } = diff.error;
      return err(new ReviewJobError(message, code, PERMANENT_DIFF_CODES.has(code)));
    }
    if (
      diff.data.workspaceOid !== job.evaluatedSha ||
      diff.data.mergeBaseOid !== job.mergeBaseSha
    ) {
      log.info("Workspace moved since the run evaluated it; not reviewing", {
        evaluatedSha: job.evaluatedSha,
        tip: diff.data.workspaceOid,
      });
      return complete({ claimedAt, failure: REVIEW_JOB_DETAIL.moved, diff: null });
    }

    // A follow-up push is reviewed as its new commits, exactly as the inline
    // path plans it (SI-36, SI-145), named checks included (SI-219). Planned
    // here, at the commits the run evaluated, rather than when the job was
    // made: the job only runs on those commits, and its last review is the
    // same one then and now, since a newer run would have superseded it.
    // The plan is incremental only when the last review's commit is an
    // ancestor of the job's (`buildReviewDelta` checks it in the workspace's
    // own history, SI-224), so a job never plans or stamps against a review
    // of commits it doesn't contain; anything else reviews the whole change.
    const prior = await loadPriorReview(env.DB, log, change.id);
    const incremental =
      prior !== undefined
        ? await planIncrementalReview({
            artifacts: env.ARTIFACTS,
            workspaceRemote,
            logger: log,
            prior,
            tipSha: job.evaluatedSha,
            forkPointSha: job.mergeBaseSha,
            fullDiff: diff.data.diff,
            ...(job.policy.review?.checks !== undefined
              ? { checks: job.policy.review.checks }
              : {}),
          })
        : null;
    const intent = changeIntent({ title: change.title, description: change.description });
    const planned: PlannedReview = { prior, incremental, intent: { change: intent } };

    const billingSubject = await resolveBillingSubject(env.DB, log, project);
    const billing = billingContextFor(billingSubject, project.id, job.actorUserId);
    const outcome = await reviewer.run({
      env,
      logger: log,
      jobId,
      project,
      policy: incrementalReviewPolicy(job.policy, incremental),
      diff: diff.data.diff,
      ...(incremental !== null ? { incrementalReview: incremental.input } : {}),
      evaluatedSha: job.evaluatedSha,
      mergeBaseSha: job.mergeBaseSha,
      workspaceRemote,
      ...(intent !== undefined ? { change: intent } : {}),
      ...(billing !== undefined ? { billing } : {}),
      deadline: Date.parse(job.deadlineAt),
    });
    if (outcome.status === "started") {
      log.info("Review started elsewhere; waiting for it to report back", {
        externalRef: outcome.externalRef,
      });
      return ok(undefined);
    }
    return complete({
      claimedAt,
      result: withCarriedChecks(outcome.result, incremental, job.policy),
      diff: diff.data.diff,
      planned,
    });
  };
  try {
    const result = await reviewClaimed();
    if (!result.success) await releaseReviewerJob(env.DB, log, { id: jobId, startedAt: claimedAt });
    return result;
  } catch (error) {
    await releaseReviewerJob(env.DB, log, { id: jobId, startedAt: claimedAt });
    throw error;
  }
}

/**
 * Where a `review.run` message goes: the reviews queue when an operator has
 * bound one (`stratum-reviews`), so reviews stop sharing the evaluation
 * consumer's slots; otherwise the evaluation queue, as before. Both consumers
 * run the same job, so a message already on either is handled after a switch.
 */
export function reviewQueue(
  env: Pick<Env, "REVIEW_QUEUE" | "EVALUATION_QUEUE">,
): Pick<Queue<RunReviewMessage>, "send"> | undefined {
  return env.REVIEW_QUEUE ?? env.EVALUATION_QUEUE;
}

/**
 * Send a new job its message, or run it here if it cannot be sent: the run
 * that made it has nothing else to wait for. A job that fails here is left
 * open for {@link sweepOverdueReviewerJobs}.
 */
export async function dispatchReviewJob(
  env: Env,
  logger: Logger,
  job: Pick<ReviewerJob, "id" | "changeId" | "runId" | "reviewer">,
  options: { waitUntil?: (promise: Promise<unknown>) => void } = {},
): Promise<void> {
  const message: RunReviewMessage = {
    type: "review.run",
    jobId: job.id,
    changeId: job.changeId,
    runId: job.runId,
    reviewer: job.reviewer,
  };
  const queue = reviewQueue(env);
  if (queue) {
    try {
      await queue.send(message);
      return;
    } catch (error) {
      logger.error(
        "Review queue send failed; running the review here",
        error instanceof Error ? error : new Error(String(error)),
        { jobId: job.id },
      );
    }
  }
  try {
    const ran = await runReviewJob(
      env,
      logger,
      { jobId: job.id },
      options.waitUntil ? { waitUntil: options.waitUntil } : {},
    );
    if (!ran.success) {
      logger.warn("Review run here failed; the sweep will retry it", {
        jobId: job.id,
        error: ran.error.message,
      });
    }
  } catch (error) {
    logger.error(
      "Review run here threw; the sweep will retry it",
      error instanceof Error ? error : new Error(String(error)),
      { jobId: job.id },
    );
  }
}

/**
 * Settle reviewer jobs that never reported back (SI-33): runs with the
 * evaluation sweep. A job past its deadline and the grace is sent again, with
 * a new deadline, while it has had fewer than {@link MAX_REVIEW_JOB_ATTEMPTS}
 * starts; after that, or with no queue to send to, it is completed as
 * incomplete so its pending row does not stay pending, or, for a blocking
 * job, so its change does not stay `evaluating`.
 */
export async function sweepOverdueReviewerJobs(
  env: Env,
  logger: Logger,
  now: Date = new Date(),
): Promise<{ resent: number; failed: number }> {
  const overdue = await listOverdueReviewerJobs(env.DB, logger, {
    now: new Date(now.getTime() - REVIEW_JOB_SWEEP_GRACE_MS).toISOString(),
    limit: SWEEP_BATCH_LIMIT,
  });
  if (!overdue.success) return { resent: 0, failed: 0 };

  let resent = 0;
  let failed = 0;
  for (const job of overdue.data) {
    const queue = reviewQueue(env);
    if (!queue || job.attempts >= MAX_REVIEW_JOB_ATTEMPTS) {
      const done = await completeReviewerJob(env, logger, {
        jobId: job.id,
        failure: REVIEW_JOB_DETAIL.lost,
      });
      if (done.success) failed++;
      continue;
    }
    const moved = await rescheduleReviewerJob(env.DB, logger, {
      id: job.id,
      attempts: job.attempts,
      deadlineAt: reviewJobDeadline(env, job.policy, now.getTime()),
    });
    if (!moved.success || !moved.data.applied) continue;
    try {
      await queue.send({
        type: "review.run",
        jobId: job.id,
        changeId: job.changeId,
        runId: job.runId,
        reviewer: job.reviewer,
      });
      resent++;
    } catch (error) {
      // The attempt is counted, so a queue that stays down still ends in an
      // incomplete review rather than an endless loop of re-sends.
      logger.error(
        "Failed to re-send an overdue reviewer job",
        error instanceof Error ? error : new Error(String(error)),
        { jobId: job.id },
      );
    }
  }
  if (resent > 0 || failed > 0) {
    logger.warn("Recovered overdue reviewer jobs", { resent, failed });
  }
  return { resent, failed };
}

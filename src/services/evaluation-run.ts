/**
 * Asynchronous evaluation (#412, ADR 009): dispatching a run, executing it,
 * and recovering one that never finished.
 *
 * A change waiting on a verdict sits in status `evaluating` with an
 * `eval_run_id`. {@link dispatchEvaluationRun} hands that run to
 * `EVALUATION_QUEUE`; the consumer (`src/queue/evaluation-queue.ts`) calls
 * {@link runEvaluationJob}; the five-minute cron calls
 * {@link sweepStuckEvaluations} for any run that was lost on the way. Every
 * write a run makes is keyed to its run id (`src/storage/change-evaluation.ts`),
 * so only the run the change is currently waiting on can ever record a verdict.
 */
import { diffTouchesProtectedConfig } from "../evaluation";
import { diffFilePaths } from "../evaluation/diff-lines";
import { diffTouchesGitHubConfig } from "../evaluation/policy-loader";
import { policySourceOf } from "../evaluation/policy-source";
import type { EvalPolicy, EvalResult } from "../evaluation/types";
import { type FlagEnv, type FlagScope, flags, projectFlagScope } from "../flags";
import { reportStandingVerdict } from "../github/report-standing";
import { buildEvaluationReport } from "../github/sync";
import { emitEvent } from "../queue/events";
import { recordAudit } from "../storage/audit";
import {
  type FinalizeEvaluationRunResult,
  failEvaluationRun,
  finalizeEvaluationRun,
  getEvaluationRequester,
  listStuckEvaluations,
  newEvaluationRunId,
  redispatchEvaluationRun,
} from "../storage/change-evaluation";
import { recordChangedPaths } from "../storage/change-overlap";
import { getChange, type UpdateChangeStatusOpts } from "../storage/changes";
import { type BillingSubject, type CostSample, recordCosts } from "../storage/costs";
import type { EvalRun } from "../storage/eval-runs";
import { recordQueueWait } from "../storage/evaluation-queue-waits";
import {
  getExternalPullRequestByChange,
  supersedeImportedChange,
} from "../storage/external-pull-requests";
import { projectForChange } from "../storage/project-for-change";
import {
  findOpenReviewerJob,
  finishReviewerJobStatement,
  insertReviewerJobStatement,
  type ReviewerJob,
} from "../storage/reviewer-jobs";
import { getWorkspace } from "../storage/state";
import type { Change, Env, EvaluateChangeMessage, ProjectEntry } from "../types";
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";
import {
  changeIntent,
  combineVerdict,
  type EvaluationRun,
  evaluatedEventExtras,
  evaluateWorkspace,
  PERMANENT_DIFF_CODES,
} from "./change-flow";
import { dispatchChecks, dispatchTextOf } from "./check-runs";
import {
  loadPriorReview,
  type PlannedReview,
  reviewIdentity,
  stampReviews,
  withBase,
} from "./incremental-review";
import {
  dispatchReviewJob,
  incompleteReview,
  llmReviewer,
  reviewJobDeadline,
  storablePolicy,
} from "./review-job";

/**
 * A run that could not produce a verdict. `permanent` decides whether the
 * consumer redelivers it: a change or workspace that no longer exists, or a
 * tree the diff refuses outright (submodules), fails the same way every time.
 */
export class EvaluationJobError extends AppError {
  constructor(
    message: string,
    code: string,
    statusCode: number,
    public readonly permanent: boolean,
  ) {
    super(message, code, statusCode);
    this.name = "EvaluationJobError";
  }
}

/** What a caller with a request in hand can lend a run. A queue consumer has neither. */
export interface EvaluationRunOptions {
  waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * Origin of the request that ran the evaluation inline. Only used to tell a
   * check runner where to report when the operator has not set `APP_URL`
   * (#414); a run executing on the queue has no request and relies on it.
   */
  requestOrigin?: string;
  /**
   * The queue consumer's run may leave an advisory AI review to a reviewer job
   * when `ASYNC_REVIEW` allows it (SI-33). Every other caller runs the review
   * inline, as before.
   */
  allowAsyncReview?: boolean;
  /**
   * The run was picked up from the evaluation queue, so its wait between being
   * requested and starting counts toward queue-wait statistics (SI-122).
   * Inline runs never waited and are recorded as inline.
   */
  queued?: boolean;
}

/**
 * The `async-review` flag (SI-33, a runtime flag since SI-264; its env var
 * fallback is `ASYNC_REVIEW`). Anything but "advisory" or "all" is off.
 * "advisory" defers advisory AI reviews; "all" defers blocking ones too.
 */
export async function asyncReviewMode(
  env: FlagEnv,
  scope: FlagScope = {},
): Promise<"off" | "advisory" | "all"> {
  const value = await flags.getString(env, "async-review", scope);
  return value === "advisory" || value === "all" ? value : "off";
}

export type EvaluationJobOutcome =
  | { status: "applied"; change: Change; evalResult: EvalResult; evalRuns: EvalRun[] }
  /** The change no longer waits on this run; nothing was (or should be) written. */
  | { status: "superseded" }
  /**
   * The fast gates ran and the change stays `evaluating` until its blocking
   * AI review's job lands (SI-33); that job records the verdict.
   */
  | { status: "deferred" };

/**
 * Execute one evaluation run and record its verdict — if, when it finishes,
 * the change is still waiting on it.
 *
 * Writes nothing for a superseded run, by construction rather than by a check
 * up front: the up-front check only saves the work, and the guarded batch in
 * `finalizeEvaluationRun` is what makes a stale verdict impossible to land,
 * however long the evaluators took.
 */
export async function runEvaluationJob(
  env: Env,
  logger: Logger,
  message: Pick<EvaluateChangeMessage, "changeId" | "runId" | "rereview">,
  options: EvaluationRunOptions = {},
): Promise<Result<EvaluationJobOutcome, EvaluationJobError>> {
  const { changeId, runId } = message;
  const { waitUntil } = options;
  const log = logger.child ? logger.child({ changeId, runId }) : logger;

  const changeResult = await getChange(env.DB, log, changeId);
  if (!changeResult.success) {
    if (changeResult.error.code === "NOT_FOUND") return ok({ status: "superseded" });
    return err(transient(changeResult.error));
  }
  const change = changeResult.data;
  // How long the run waited between being requested and a consumer picking it
  // up (SI-122): the number that says whether evaluation concurrency is enough.
  const requestedAt = change.evalRequestedAt ? Date.parse(change.evalRequestedAt) : Number.NaN;
  const pickedUpAt = Date.now();
  const queueWaitMs = Number.isNaN(requestedAt) ? undefined : Math.max(0, pickedUpAt - requestedAt);
  if (change.status !== "evaluating" || change.evalRunId !== runId) {
    log.info("Evaluation run superseded before it started", {
      status: change.status,
      currentRunId: change.evalRunId,
    });
    return ok({ status: "superseded" });
  }
  log.info("Evaluation run started", { ...(queueWaitMs !== undefined ? { queueWaitMs } : {}) });
  // An inline run is recorded too, marked so, only so that the stuck-run sweep
  // never mistakes it for a run still waiting on the queue; statistics skip it.
  if (queueWaitMs !== undefined && change.evalRequestedAt) {
    await recordQueueWait(env.DB, log, {
      runId,
      changeId,
      requestedAt: change.evalRequestedAt,
      startedAt: new Date(pickedUpAt).toISOString(),
      waitMs: queueWaitMs,
      source: options.queued === true ? "queue" : "inline",
    });
  }

  // A change from a pull request on the mirror is evaluated only at the head
  // that was imported. An import that died after starting its run, or whose
  // look at the head failed, can leave a run for commits the pull request has
  // moved past; this is where every way of running it arrives (the queue, an
  // inline run, the sweep that recovers a stuck one). The change goes back to
  // `external` and nothing is evaluated. A failed lookup is retried, never
  // read as "no pull request".
  const origin = await getExternalPullRequestByChange(env.DB, log, changeId);
  if (!origin.success) return err(transient(origin.error));
  if (origin.data !== null && origin.data.headSha !== origin.data.importedHeadSha) {
    // Only as this run: by the time this write lands a maintainer may have
    // imported the new head and started another.
    const returned = await supersedeImportedChange(env.DB, log, changeId, { forRunId: runId });
    if (!returned.success) return err(transient(returned.error));
    log.info("Evaluation run dropped: the pull request has commits past the imported ones", {
      prNumber: origin.data.prNumber,
      headSha: origin.data.headSha,
      importedHeadSha: origin.data.importedHeadSha,
    });
    return ok({ status: "superseded" });
  }

  // A redelivered message for a run whose fast gates already ran: the change
  // waits on that run's blocking review job (SI-33), not on another pass.
  if (options.allowAsyncReview === true) {
    const open = await findOpenReviewerJob(env.DB, log, { changeId, runId });
    if (!open.success) return err(transient(open.error));
    if (open.data !== null) {
      log.info("The run's AI review job is already open", { jobId: open.data.id });
      return ok({ status: "deferred" });
    }
  }

  const projectResult = await projectForChange(env.STATE, change, log);
  if (!projectResult.success) {
    return err(
      projectResult.error.code === "NOT_FOUND"
        ? new EvaluationJobError("Project no longer exists", "NOT_FOUND", 404, true)
        : transient(projectResult.error),
    );
  }
  const project = projectResult.data;

  const workspaceResult = await getWorkspace(env.STATE, project.id, change.workspace, log);
  if (!workspaceResult.success) {
    return err(
      workspaceResult.error.code === "NOT_FOUND"
        ? new EvaluationJobError(
            `Workspace '${change.workspace}' no longer exists`,
            "NOT_FOUND",
            404,
            true,
          )
        : transient(workspaceResult.error),
    );
  }

  const requester = await getEvaluationRequester(env.DB, log, changeId);
  // The user an allowance follows: whoever asked for this run, else the
  // change's human author. A lookup failure falls back the same way — it
  // decides attribution, never whether the gate runs.
  const actorUserId = (requester.success ? requester.data : undefined) ?? change.createdByUserId;

  // How far the change was last reviewed, so a follow-up push is reviewed as
  // its new commits (SI-36).
  const priorReview = await loadPriorReview(env.DB, log, changeId);
  // Read fresh from D1, never from the message: a run is current only while
  // the change still names it (SI-122). A failed read counts as current, so a
  // database blip costs a review rather than skipping a verdict.
  const stillCurrent = async (): Promise<boolean> => {
    const latest = await getChange(env.DB, log, changeId);
    if (!latest.success) return latest.error.code !== "NOT_FOUND";
    return latest.data.status === "evaluating" && latest.data.evalRunId === runId;
  };
  const reviewMode =
    options.allowAsyncReview === true
      ? await asyncReviewMode(env, projectFlagScope(project))
      : "off";
  const evaluation = await evaluateWorkspace(env, log, {
    project,
    workspaceRemote: workspaceResult.data.remote,
    ...(actorUserId !== undefined ? { actorUserId } : {}),
    ...(waitUntil !== undefined ? { waitUntil } : {}),
    change: { title: change.title, description: change.description },
    ...(priorReview !== undefined ? { priorReview } : {}),
    stillCurrent,
    ...(reviewMode !== "off" ? { deferReview: reviewMode } : {}),
    ...(message.rereview === true ? { rereview: true } : {}),
  });
  if (!evaluation.success) {
    if (evaluation.error.code === "EVALUATION_SUPERSEDED") {
      log.info("Evaluation run superseded before its evaluators ran; nothing spent on a review");
      // The diff was built before the check, so that git work is still a cost.
      // No billing subject: it is resolved only once evaluators are about to run.
      await recordCosts(
        env.DB,
        log,
        {
          project: change.project,
          projectId: change.projectId ?? project.id,
          changeId,
          workspace: change.workspace,
        },
        [{ kind: "git_ops", quantity: 2 }],
      );
      return ok({ status: "superseded" });
    }
    const { message: why, code, statusCode } = evaluation.error;
    return err(new EvaluationJobError(why, code, statusCode, PERMANENT_DIFF_CODES.has(code)));
  }
  const {
    diff,
    evaluatedSha,
    evaluatedTreeOid,
    workspaceHeadSha,
    baseOid,
    mergeBaseOid,
    evalRuns,
    evalResult,
    billingSubject,
    policy,
    reviewDeferred,
    reviewIndex,
  } = evaluation.data;

  // Stale-approval dismissal, exactly as the inline re-evaluate route decides
  // it (#193): either endpoint of the diff moving invalidates an approval of
  // the old one. Absent pins (a change's first run) dismiss nothing on the tip,
  // and an approval given while the first run was pending is dismissed only if
  // the base it was looking at moved.
  const tipChanged = change.evaluatedSha !== undefined && change.evaluatedSha !== evaluatedSha;
  const baseChanged = change.baseSha !== undefined && change.baseSha !== baseOid;
  const newStatus = evalResult.passed ? "accepted" : "needs_changes";
  const statusOpts = {
    evalScore: evalResult.score,
    evalPassed: evalResult.passed,
    evalReason: evalResult.reason,
    evaluatedSha,
    evaluatedTreeOid,
    baseSha: baseOid,
    forkPointSha: mergeBaseOid,
    ...(workspaceHeadSha ? { workspaceHeadSha } : {}),
    touchesProtectedConfig: diffTouchesProtectedConfig(diff),
    touchesGitHubConfig: diffTouchesGitHubConfig(diff),
    policyAbsent: policy.absent === true,
    policySource: policySourceOf(policy),
  };

  if (reviewDeferred === "blocking") {
    // Everything the verdict needs once the review lands, as this run would
    // have used it. Not the diff: the job reads it again, and checks it is
    // still this run's.
    const { evalScore: _s, evalPassed: _p, evalReason: _r, ...pins } = statusOpts;
    const gate: BlockingReviewGate = { runs: evalRuns, reviewIndex, pins, tipChanged, baseChanged };
    const { statement, job } = insertReviewerJobStatement(env.DB, {
      changeId,
      runId,
      reviewer: llmReviewer.kind,
      evaluatedSha,
      mergeBaseSha: mergeBaseOid,
      mode: "blocking",
      policy: storablePolicy(policy),
      gate: JSON.stringify(gate),
      ...(actorUserId !== undefined ? { actorUserId } : {}),
      deadlineAt: reviewJobDeadline(env, policy),
    });
    let created: boolean;
    try {
      created = ((await statement.run()).meta?.changes ?? 0) > 0;
    } catch (error) {
      return err(transient(error instanceof Error ? error : new Error(String(error))));
    }
    // The fast evaluators ran, whatever happens to the review.
    await recordRunCosts(env, log, {
      change,
      project,
      billingSubject,
      actorUserId,
      evalRuns,
      waitUntil,
    });
    if (!created) {
      log.info("Evaluation run superseded, or its review already queued; nothing to dispatch");
      return ok({ status: "superseded" });
    }
    log.info("Fast gates done; the change waits on its AI review job", { jobId: job.id });
    await dispatchReviewJob(env, log, job, options);
    return ok({ status: "deferred" });
  }

  // The deferred review's job lands with the verdict or not at all (SI-33).
  let reviewJob: ReviewerJob | undefined;
  const finalized = await finalizeEvaluationRun(env.DB, log, {
    changeId,
    runId,
    status: newStatus,
    opts: statusOpts,
    evalRuns,
    dismissApprovals: tipChanged || baseChanged,
    ...(reviewDeferred === "advisory"
      ? {
          guardedStatements: (runs: EvalRun[]) => {
            const placeholder = runs.find((run) => run.outcome?.kind === "pending");
            if (placeholder === undefined) return [];
            const { statement, job } = insertReviewerJobStatement(env.DB, {
              changeId,
              runId,
              reviewer: llmReviewer.kind,
              evaluatedSha,
              mergeBaseSha: mergeBaseOid,
              mode: "advisory",
              policy: storablePolicy(policy),
              placeholderEvalRunId: placeholder.id,
              ...(actorUserId !== undefined ? { actorUserId } : {}),
              deadlineAt: reviewJobDeadline(env, policy),
            });
            reviewJob = job;
            return [statement];
          },
        }
      : {}),
  });
  if (!finalized.success) return err(transient(finalized.error));

  const outcome = await recordRunVerdict(env, log, {
    change,
    project,
    runId,
    finalized,
    evalRuns,
    evalResult,
    newStatus,
    diff,
    policy,
    evaluatedSha,
    evaluatedTreeOid,
    workspaceHeadSha,
    baseOid,
    mergeBaseOid,
    billingSubject,
    actorUserId,
    requester,
    tipChanged,
    baseChanged,
    options,
  });
  if (reviewJob !== undefined && finalized.data.applied) {
    await dispatchReviewJob(env, log, reviewJob, options);
  }
  return ok(outcome);
}

/**
 * What a blocking reviewer job keeps of its run's fast phase (SI-33), as
 * `reviewer_jobs.gate`: everything `runEvaluationJob` would have finished the
 * verdict with, but the AI review and the diff.
 */
export interface BlockingReviewGate {
  /** The other evaluators' runs, as they will be stored. */
  runs: EvaluationRun[];
  /** Where the review's run goes among them: the order an inline pass has. */
  reviewIndex: number;
  /** The change's pins for the evaluated revision. */
  pins: Omit<UpdateChangeStatusOpts, "evalScore" | "evalPassed" | "evalReason">;
  /** Stale-approval dismissal, decided against the pins before this run. */
  tipChanged: boolean;
  baseChanged: boolean;
}

/** A stored gate, or null when it is not one this code wrote. */
export function parseBlockingReviewGate(value: string | undefined): BlockingReviewGate | null {
  if (value === undefined) return null;
  try {
    const parsed = JSON.parse(value) as Partial<BlockingReviewGate> | null;
    if (
      parsed === null ||
      !Array.isArray(parsed.runs) ||
      typeof parsed.reviewIndex !== "number" ||
      typeof parsed.pins?.evaluatedSha !== "string" ||
      typeof parsed.tipChanged !== "boolean" ||
      typeof parsed.baseChanged !== "boolean" ||
      !parsed.runs.every(
        (run) =>
          typeof run?.evaluatorType === "string" &&
          typeof run.result?.passed === "boolean" &&
          typeof run.result.score === "number" &&
          typeof run.result.reason === "string",
      )
    ) {
      return null;
    }
    return parsed as BlockingReviewGate;
  } catch {
    return null;
  }
}

/**
 * Finish a run whose blocking AI review ran as a reviewer job (SI-33), with
 * the review's result: exactly the verdict {@link runEvaluationJob} would
 * have recorded had the review run inline. The review's run joins the stored
 * fast runs where an inline pass puts it, the verdict is combined and the
 * review stamped as there, and the verdict, rows and the job's finish land in
 * one batch, only while the change is still `evaluating` on this run. Then
 * {@link recordRunVerdict} follows, as for any run (costs aside: the fast
 * evaluators' were recorded when they ran, the review's by the job).
 *
 * A gate this code cannot read fails the change closed: the review is
 * recorded as one that could not run, with no other runs. With `diff` null
 * the run's diff could not be read again, so its paths and checks are left
 * for the next run, which the change needs anyway.
 */
export async function finishBlockingReview(
  env: Env,
  log: Logger,
  args: {
    job: ReviewerJob;
    change: Change;
    project: ProjectEntry | undefined;
    review: EvalResult;
    jobStatus: "done" | "failed";
    jobReason?: string;
    diff: string | null;
    now: string;
    /**
     * How the job planned its review (SI-219): the last review it read and
     * the incremental review it ran, or null for a full one. Left out, the
     * last review is read again and the review counts as full.
     */
    planned?: PlannedReview;
    waitUntil?: (promise: Promise<unknown>) => void;
  },
): Promise<Result<{ applied: boolean }, AppError>> {
  const { job, change, project } = args;
  const stored = parseBlockingReviewGate(job.gate);
  const gate: BlockingReviewGate = stored ?? {
    runs: [],
    reviewIndex: 0,
    pins: { evaluatedSha: job.evaluatedSha, forkPointSha: job.mergeBaseSha },
    tipChanged: true,
    baseChanged: true,
  };
  const review =
    stored === null ? incompleteReview("the other gates' results were lost") : args.review;
  const runs: EvaluationRun[] = gate.runs.map(({ evaluatorType, result }) => ({
    evaluatorType,
    result: { ...result },
  }));
  runs.splice(Math.min(gate.reviewIndex, runs.length), 0, {
    evaluatorType: llmReviewer.evaluatorType,
    result: review,
  });
  const combined = combineVerdict(runs, job.policy, log);
  const stamped = stampReviews(combined.evalRuns, {
    tipSha: job.evaluatedSha,
    // The prior the job planned with, even none (see completeReviewerJob).
    prior: args.planned ? args.planned.prior : await loadPriorReview(env.DB, log, change.id),
    incremental: stored === null ? null : (args.planned?.incremental ?? null),
    identity: await withBase(
      reviewIdentity(job.policy),
      job.mergeBaseSha,
      args.planned?.intent
        ? args.planned.intent.change
        : changeIntent({ title: change.title, description: change.description }),
    ),
  });
  const evalRuns = stamped.runs;
  const evalResult =
    stamped.note === ""
      ? combined.evalResult
      : { ...combined.evalResult, reason: `${combined.evalResult.reason} ${stamped.note}` };
  const newStatus = evalResult.passed ? "accepted" : "needs_changes";
  const finalized = await finalizeEvaluationRun(env.DB, log, {
    changeId: change.id,
    runId: job.runId,
    status: newStatus,
    opts: {
      evalScore: evalResult.score,
      evalPassed: evalResult.passed,
      evalReason: evalResult.reason,
      ...gate.pins,
    },
    evalRuns,
    dismissApprovals: gate.tipChanged || gate.baseChanged,
    guardedStatements: () => [
      finishReviewerJobStatement(env.DB, {
        id: job.id,
        status: args.jobStatus,
        ...(args.jobReason !== undefined ? { reason: args.jobReason } : {}),
        now: args.now,
        whileEvaluating: { changeId: change.id, runId: job.runId },
      }),
    ],
  });
  if (!finalized.success) return finalized;
  if (!finalized.data.applied || project === undefined) {
    return ok({ applied: finalized.data.applied });
  }
  await recordRunVerdict(env, log, {
    change,
    project,
    runId: job.runId,
    finalized,
    evalRuns,
    evalResult,
    newStatus,
    diff: args.diff,
    policy: job.policy,
    evaluatedSha: job.evaluatedSha,
    evaluatedTreeOid: gate.pins.evaluatedTreeOid ?? "",
    workspaceHeadSha: gate.pins.workspaceHeadSha ?? "",
    baseOid: gate.pins.baseSha ?? job.mergeBaseSha,
    mergeBaseOid: job.mergeBaseSha,
    billingSubject: null,
    actorUserId: job.actorUserId,
    requester: await getEvaluationRequester(env.DB, log, change.id),
    tipChanged: gate.tipChanged,
    baseChanged: gate.baseChanged,
    options: args.waitUntil !== undefined ? { waitUntil: args.waitUntil } : {},
    costsRecorded: true,
  });
  return ok({ applied: true });
}

/** What {@link recordRunVerdict} needs from the run whose verdict was just written. */
interface RunVerdict {
  change: Change;
  project: ProjectEntry;
  runId: string;
  /** The guarded write's answer: whether the verdict landed, and what it dismissed. */
  finalized: { data: FinalizeEvaluationRunResult };
  evalRuns: EvaluationRun[];
  evalResult: EvalResult;
  newStatus: "accepted" | "needs_changes";
  /** Null when it could not be read again (a blocking review's job, SI-33). */
  diff: string | null;
  policy: EvalPolicy;
  evaluatedSha: string;
  evaluatedTreeOid: string;
  workspaceHeadSha: string;
  baseOid: string;
  mergeBaseOid: string;
  billingSubject: BillingSubject | null;
  actorUserId: string | undefined;
  requester: Result<string | undefined, AppError>;
  tipChanged: boolean;
  baseChanged: boolean;
  options: EvaluationRunOptions;
  /** Already recorded when the evaluators ran (a blocking review's job, SI-33). */
  costsRecorded?: boolean;
}

/** A run's costs: its git reads and whatever each evaluator reported. */
async function recordRunCosts(
  env: Env,
  log: Logger,
  args: {
    change: Change;
    project: ProjectEntry;
    billingSubject: BillingSubject | null;
    actorUserId: string | undefined;
    evalRuns: EvaluationRun[];
    waitUntil: ((promise: Promise<unknown>) => void) | undefined;
  },
): Promise<void> {
  const { change, project, billingSubject, actorUserId, waitUntil } = args;
  const costSamples: CostSample[] = [
    { kind: "git_ops", quantity: 2 },
    ...args.evalRuns.flatMap(({ result }) => result.costs ?? []),
  ];
  await recordCosts(
    env.DB,
    log,
    {
      project: change.project,
      projectId: change.projectId ?? project.id,
      changeId: change.id,
      workspace: change.workspace,
      ...(billingSubject ?? {}),
      notify: {
        env,
        ...(actorUserId !== undefined ? { actorUserId } : {}),
        ...(waitUntil !== undefined ? { waitUntil } : {}),
      },
    },
    costSamples,
  );
}

/**
 * Everything that follows a run's verdict being written: its costs, and for a
 * verdict that landed, the changed paths, check dispatch, approval-dismissal
 * audit, `change.evaluated` event and GitHub report. Split out of
 * {@link runEvaluationJob} so a verdict finished by a later job (SI-33) is
 * followed by exactly the same steps.
 */
async function recordRunVerdict(
  env: Env,
  log: Logger,
  verdict: RunVerdict,
): Promise<EvaluationJobOutcome> {
  const {
    change,
    project,
    runId,
    finalized,
    evalRuns,
    evalResult,
    newStatus,
    diff,
    policy,
    evaluatedSha,
    evaluatedTreeOid,
    workspaceHeadSha,
    baseOid,
    mergeBaseOid,
    billingSubject,
    actorUserId,
    requester,
    tipChanged,
    baseChanged,
    options,
  } = verdict;
  const changeId = change.id;
  const { waitUntil } = options;

  // Recorded whether or not the verdict landed: the evaluators ran and the
  // spend happened either way, and a superseded run is still a real cost.
  if (verdict.costsRecorded !== true) {
    await recordRunCosts(env, log, {
      change,
      project,
      billingSubject,
      actorUserId,
      evalRuns,
      waitUntil,
    });
  }

  if (!finalized.data.applied) {
    log.info("Evaluation run superseded while running; verdict discarded", {
      passed: evalResult.passed,
    });
    return { status: "superseded" };
  }

  // The files this revision touches, so open changes that edit the same files
  // can see each other (SI-59). Only for a verdict that landed, like the
  // checks below: a superseded run's diff is not the change's current one.
  if (diff === null) {
    log.warn("The run's diff could not be read again; its paths and checks wait for the next run");
  } else {
    await recordChangedPaths(env.DB, log, {
      changeId,
      projectId: change.projectId ?? project.id,
      paths: diffFilePaths(diff),
    });
  }

  // Only for a verdict that landed (#414): a superseded run's revision is not
  // the one the change is on, and the run that superseded it dispatches its
  // own. Before the event below, so a subscriber reacting to
  // `change.evaluated` finds the revision's checks already queued.
  if (diff !== null) {
    await dispatchChecks(env, log, {
      changeId,
      // A later run that begins while this one dispatches takes the change over.
      forRun: runId,
      ...dispatchTextOf(change),
      project,
      policy,
      diff,
      baseSha: mergeBaseOid,
      headSha: evaluatedSha,
      headTreeSha: evaluatedTreeOid,
      ...(options.requestOrigin !== undefined ? { requestOrigin: options.requestOrigin } : {}),
    });
  }

  const { dismissedReviewerIds } = finalized.data;
  if (dismissedReviewerIds.length > 0) {
    const auditResult = await recordAudit(env.DB, log, {
      action: "review.approvals_dismissed",
      ...(requester.success && requester.data !== undefined
        ? { actorType: "user" as const, actorId: requester.data }
        : { actorType: "system" as const }),
      subject: changeId,
      project,
      detail: {
        project: change.project,
        dismissed: dismissedReviewerIds.length,
        dismissedReviewerIds,
        previousEvaluatedSha: change.evaluatedSha,
        evaluatedSha,
        previousBaseSha: change.baseSha,
        baseSha: baseOid,
        dismissedFor: tipChanged && baseChanged ? "tip+base" : tipChanged ? "tip" : "base",
      },
    });
    if (!auditResult.success) {
      log.error("Failed to audit approval dismissal", auditResult.error, { changeId });
    }
  }

  await emitEvent(
    env.DB,
    env.EVENTS_QUEUE,
    {
      type: "change.evaluated",
      project: change.project,
      changeId,
      score: evalResult.score,
      passed: evalResult.passed,
      ...evaluatedEventExtras(change, evalRuns, evalResult),
    },
    { type: "system" },
    log,
    change.projectId ?? project.id,
  );

  // The flag as this run stored it, not the previous run's (SI-228).
  const { policyAbsent: _priorPolicyAbsent, policySource: _priorSource, ...unflagged } = change;
  const updatedChange: Change = {
    ...unflagged,
    ...(policy.absent === true ? { policyAbsent: true } : {}),
    policySource: policySourceOf(policy),
    // What the row landed on: a request for changes made while the run was
    // pending turns a pass into needs_changes.
    status: finalized.data.status ?? newStatus,
    evalScore: evalResult.score,
    evalPassed: evalResult.passed,
    evalReason: evalResult.reason,
    evaluatedSha,
    evaluatedTreeOid,
    baseSha: baseOid,
    forkPointSha: mergeBaseOid,
    ...(workspaceHeadSha ? { workspaceHeadSha } : {}),
  };

  // Best-effort by contract, as on every other evaluation path: a GitHub
  // failure never fails the evaluation. Through the standing-verdict check,
  // as the inline route reports: an older run's report still in flight must
  // not be the last word after a newer run has reported.
  const report = reportStandingVerdict(env, log, {
    changeId,
    project,
    runId,
    report: buildEvaluationReport(evalResult, evalRuns, policy.absent === true),
  });
  if (waitUntil) waitUntil(report);
  else await report;

  log.info("Evaluation run recorded", {
    status: updatedChange.status,
    evalScore: evalResult.score,
  });
  return {
    status: "applied",
    change: updatedChange,
    evalResult,
    evalRuns: finalized.data.runs,
  };
}

function transient(error: AppError | Error): EvaluationJobError {
  const code = error instanceof AppError ? error.code : "INTERNAL_ERROR";
  return new EvaluationJobError(error.message, code, 500, false);
}

/**
 * Fail a run closed and announce it. The event says `passed: false` because
 * that is what the gate now reports; a subscriber waiting for a verdict on
 * this change would otherwise wait forever.
 */
export async function failEvaluationJob(
  env: Env,
  logger: Logger,
  args: { changeId: string; runId: string | null; reason: string },
): Promise<void> {
  const failed = await failEvaluationRun(env.DB, logger, args);
  if (!failed.success || !failed.data.applied) return;

  const change = await getChange(env.DB, logger, args.changeId);
  if (!change.success) return;
  await emitEvent(
    env.DB,
    env.EVENTS_QUEUE,
    {
      type: "change.evaluated",
      project: change.data.project,
      changeId: args.changeId,
      score: 0,
      passed: false,
      // No gate gave this verdict: the run could not finish. Only the title.
      ...(change.data.title ? { title: change.data.title } : {}),
    },
    { type: "system" },
    logger,
    change.data.projectId,
  );
}

/** The reason recorded on a change whose run could not produce a verdict. */
export function evaluationFailureReason(detail: string): string {
  return `Evaluation did not complete: ${detail}. Re-evaluate the change to try again.`;
}

export type DispatchOutcome =
  | { mode: "queued" }
  /** The run executed inline because it could not be queued. */
  | {
      mode: "inline";
      result: Result<EvaluationJobOutcome, EvaluationJobError>;
    };

/**
 * Hand a run to the evaluation queue; run it inline if the queue is not bound
 * or the send fails.
 *
 * Inline is the degraded path, not an error: the change is already in
 * `evaluating` under this run, and the alternative — leaving it there until the
 * sweep notices — would stall a submitter for the sweep's whole threshold over
 * a queue blip. An inline run that cannot produce a verdict is failed closed
 * here, since no redelivery will come for it.
 */
export async function dispatchEvaluationRun(
  env: Env,
  logger: Logger,
  message: { changeId: string; runId: string; rereview?: true },
  options: EvaluationRunOptions = {},
): Promise<DispatchOutcome> {
  if (env.EVALUATION_QUEUE) {
    try {
      await env.EVALUATION_QUEUE.send({ type: "change.evaluate", ...message });
      return { mode: "queued" };
    } catch (error) {
      logger.error(
        "Evaluation queue send failed; running the evaluation inline",
        error instanceof Error ? error : new Error(String(error)),
        message,
      );
    }
  }
  let result: Result<EvaluationJobOutcome, EvaluationJobError>;
  try {
    result = await runEvaluationJob(env, logger, message, options);
  } catch (error) {
    // `runEvaluationJob` returns a Result, but a runtime fault below it must
    // still fail the run closed: no redelivery will come for an inline run.
    const cause = error instanceof Error ? error : new Error(String(error));
    logger.error("Inline evaluation threw", cause, message);
    result = err(transient(cause));
  }
  if (!result.success) {
    await failEvaluationJob(env, logger, {
      ...message,
      reason: evaluationFailureReason(result.error.message),
    });
  }
  return { mode: "inline", result };
}

/**
 * How long a run may sit in `evaluating` before the sweep treats it as lost.
 *
 * Comfortably past the slowest legitimate run: every evaluator is bounded by
 * its own deadline (the sandbox's is the longest, ~160s), and the consumer gets
 * {@link MAX_EVALUATION_DELIVERIES} deliveries with a retry delay between them.
 * A sweep that fired inside that window would supersede a run that was about to
 * finish — harmless, since the old run's write is then discarded, but wasteful.
 */
export const STUCK_EVALUATION_AFTER_MS = 20 * 60_000;

/** Re-dispatches the sweep will make before failing a run closed. */
export const MAX_EVALUATION_REDISPATCHES = 2;

/**
 * Deliveries the consumer will make of one message before failing the run
 * closed. Mirrors `max_retries = 2` on the `stratum-evaluations` consumers in
 * wrangler.toml (one delivery plus two retries); if the two ever disagree the
 * sweep is still the backstop.
 */
export const MAX_EVALUATION_DELIVERIES = 3;

const SWEEP_BATCH_LIMIT = 25;

/**
 * Recover runs whose consumer crashed or whose message was lost (#412). Runs on
 * the five-minute cron.
 *
 * A stuck run is re-dispatched under a fresh run id up to
 * {@link MAX_EVALUATION_REDISPATCHES} times, then failed closed. With no
 * evaluation queue bound there is nothing to re-dispatch to, and running a
 * minutes-long evaluation inside the cron would share its budget with every
 * other sweep, so the run is failed closed straight away; re-evaluating the
 * change runs it again.
 */
export async function sweepStuckEvaluations(
  env: Env,
  logger: Logger,
  now: Date = new Date(),
): Promise<{ redispatched: number; failed: number }> {
  const cutoff = new Date(now.getTime() - STUCK_EVALUATION_AFTER_MS).toISOString();
  const stuck = await listStuckEvaluations(env.DB, logger, { cutoff, limit: SWEEP_BATCH_LIMIT });
  if (!stuck.success) return { redispatched: 0, failed: 0 };

  let redispatched = 0;
  let failed = 0;
  for (const run of stuck.data) {
    const queue = env.EVALUATION_QUEUE;
    // A run the queue never handed to a consumer is a queue wait of at least
    // its age, and the re-dispatch below restarts the clock (SI-122). Record
    // that lower bound for the replaced run, so a backlog past the stuck
    // threshold still shows in the queue-wait alert. A run that started,
    // from the queue or inline, already has its row, which this leaves as it
    // is.
    if (queue && run.runId && run.requestedAt) {
      const requestedMs = Date.parse(run.requestedAt);
      if (!Number.isNaN(requestedMs)) {
        await recordQueueWait(env.DB, logger, {
          runId: run.runId,
          changeId: run.changeId,
          requestedAt: run.requestedAt,
          startedAt: now.toISOString(),
          waitMs: Math.max(0, now.getTime() - requestedMs),
          source: "sweep",
        });
      }
    }
    if (!queue || run.attempts >= MAX_EVALUATION_REDISPATCHES) {
      await failEvaluationJob(env, logger, {
        changeId: run.changeId,
        runId: run.runId,
        reason: evaluationFailureReason(
          queue ? "the evaluation run never reported back" : "no evaluation queue is configured",
        ),
      });
      failed++;
      continue;
    }

    const runId = newEvaluationRunId();
    const swapped = await redispatchEvaluationRun(env.DB, logger, {
      changeId: run.changeId,
      previousRunId: run.runId,
      runId,
      now: now.toISOString(),
    });
    if (!swapped.success || !swapped.data.applied) continue;
    try {
      await queue.send({ type: "change.evaluate", changeId: run.changeId, runId });
      redispatched++;
    } catch (error) {
      // The attempt is already counted, so a queue that stays down still ends
      // in a closed failure rather than an endless loop of re-dispatches.
      logger.error(
        "Failed to re-dispatch a stuck evaluation run",
        error instanceof Error ? error : new Error(String(error)),
        { changeId: run.changeId },
      );
    }
  }

  if (redispatched > 0 || failed > 0) {
    logger.warn("Recovered stuck evaluation runs", { redispatched, failed });
  }
  return { redispatched, failed };
}

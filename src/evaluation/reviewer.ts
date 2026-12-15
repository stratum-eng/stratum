/**
 * A reviewer: the slow part of an evaluation, run as a job after the fast gates
 * instead of inside them (SI-33).
 *
 * The evaluation run records a `reviewer_jobs` row (`src/storage/reviewer-jobs.ts`)
 * and a queue message; whatever picks that message up looks the reviewer up by
 * its kind and calls {@link Reviewer.run}. A reviewer either answers in that
 * call (`finished`) or hands the review to something outside the Worker and
 * reports back later (`started`), which is how a container reviewer (SI-105)
 * will work: its result arrives through a signed callback naming the job.
 * Either way the job is finished in one place, so a result for a run that has
 * since been superseded is dropped there rather than in each reviewer.
 *
 * The `llm` reviewer is `llmReviewer` in `src/services/review-job.ts`.
 */
import type { Env, ProjectEntry } from "../types";
import type { Logger } from "../utils/logger";
import type {
  BillingContext,
  ChangeIntent,
  EvalPolicy,
  EvalResult,
  IncrementalReviewInput,
} from "./types";

/** Which reviewer a job runs: the platform AI review, or a container (SI-105). */
export type ReviewerKind = "llm" | "container";

/** Every reviewer kind, for validating a stored value. */
export const REVIEWER_KINDS: readonly ReviewerKind[] = ["llm", "container"];

/** What a reviewer is given: the run it reviews, pinned to the commits it evaluated. */
export interface ReviewerInput {
  env: Env;
  logger: Logger;
  /** The `reviewer_jobs` row this review answers. A deferred result names it. */
  jobId: string;
  project: ProjectEntry;
  /** The policy the evaluation run was evaluated under, not the project's current one. */
  policy: EvalPolicy;
  /** The change's diff against its merge base. */
  diff: string;
  /**
   * The commits since the change's last review, when they stand for it
   * (SI-36, SI-219): a reviewer that can read only those does, and re-checks
   * the earlier findings against them.
   */
  incrementalReview?: IncrementalReviewInput;
  /**
   * The workspace tip and merge base the run evaluated. The diff is read from
   * the current tips, so a reviewer compares these with them and gives up on a
   * workspace that has moved on, rather than reviewing a newer push under an
   * older run.
   */
  evaluatedSha: string;
  mergeBaseSha: string;
  /** The workspace's remote, for a reviewer that reads files around the diff. */
  workspaceRemote: string;
  /** The change's title and description, as untrusted author text. */
  change?: ChangeIntent;
  /** Who pays for what the review spends. Absent where no payer can be named. */
  billing?: BillingContext;
  /**
   * When the review must have answered by, in epoch milliseconds. A reviewer
   * that cannot finish by then should stop and report no verdict.
   */
  deadline: number;
}

/**
 * What a review came to in its own call: a result now, or a reference to work
 * that reports back later through the job (a container's run id, say).
 */
export type ReviewerOutcome =
  | { status: "finished"; result: EvalResult }
  | { status: "started"; externalRef: string };

export interface Reviewer {
  kind: ReviewerKind;
  /** The `eval_runs.evaluator_type` its result is recorded under, such as `llm`. */
  evaluatorType: string;
  /**
   * How long the review may take under this policy on this instance, which
   * sets the job's deadline and lease (`ASYNC_REVIEW_TIMEOUT_MS` can replace
   * the policy's own timing).
   */
  budgetMs(policy: EvalPolicy, env: Pick<Env, "ASYNC_REVIEW_TIMEOUT_MS">): number;
  run(input: ReviewerInput): Promise<ReviewerOutcome>;
}

/**
 * The agent reviewer (SI-105): an advisory review of a promoted change by an
 * agent that reads the whole repository, run as a container job on the CI
 * executor.
 *
 * Three steps, each in its own place:
 *
 * 1. {@link requestAgentReview}: when a change's verdict is reported to its
 *    pull request, put a message on the evaluation queue. Cheap and silent:
 *    nothing is read or written unless the instance lists the project.
 * 2. {@link runAgentReview}: the queue consumer. Reads the base branch's
 *    policy (`review.agent`, off by default), checks the revision is still the
 *    change's, picks the model, checks the AI review budgets, records the
 *    review and hands the job to the executor's review profile.
 * 3. {@link applyAgentReviewReport}: the executor's signed report. Records
 *    what the review cost against the same budgets as Stratum Review, then
 *    posts its findings to the pull request as an inline review in its own
 *    voice, advisory.
 *
 * Trust: the job reads a change nobody has reviewed, so everything it sends
 * back is data. The executor's report is verified with `CI_EXECUTOR_SECRET`
 * before a byte is read; its findings are checked and flattened again here;
 * its token counts come from the executor's gateway meter, which reads them
 * from the provider's own answers, never from the container. No write token,
 * GitHub or Stratum, ever leaves this Worker.
 */

import {
  announceCrossings,
  checkReviewBudget,
  guardedSpendStatements,
  reviewBudgetConfig,
  spendCrossings,
  usdForUsage,
} from "../billing/review-budget";
import { loadPolicy } from "../evaluation";
import {
  AGENT_REVIEW_BRIEF,
  type AgentReviewSettings,
  agentFindingLine,
  agentPriceKey,
  agentReviewContext,
  changedPaths,
  chooseAgentModel,
  normalizeAgentFindings,
  worstCaseUsage,
} from "../evaluation/agent-review";
import { llmProviderCatalog } from "../evaluation/llm-providers";
import { hmacSha256Hex } from "../evaluation/signing-secret";
import { resolveGitHubToken } from "../github/app-auth";
import { GitHubClient } from "../github/client";
import { AGENT_REVIEW_VOICE, postInlineReview } from "../github/inline-review";
import { resolveGitHubRepo } from "../github/sync";
import { getChange } from "../storage/changes";
import { getExternalPullRequestByChange } from "../storage/external-pull-requests";
import { freshRepoToken } from "../storage/git-ops";
import { projectPrincipal } from "../storage/github-installations";
import { getDiffBetweenReposPreferNative } from "../storage/native-diff";
import { projectForChange } from "../storage/project-for-change";
import { getWorkspace } from "../storage/state";
import {
  type AgentReviewQueueMessage,
  type Change,
  type Env,
  type ProjectEntry,
  projectDefaultBranch,
  projectDisplayName,
} from "../types";
import { constantTimeEqual } from "../utils/crypto";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";
import {
  ciExecutorConfig,
  repositorySpec,
  reviewJobAllowanceMs,
  submitReviewJob,
} from "./ci-executor";

/** Where the executor reports a review: `<origin>/api/agent-reviews/<reviewId>`. */
export const AGENT_REVIEW_CALLBACK_PATH = "/api/agent-reviews";
/** Largest report accepted: the executor sends at most 25 findings, usage and a log tail. */
export const MAX_AGENT_REVIEW_REPORT_BYTES = 128 * 1024;

const SIGNATURE_PATTERN = /^sha256=([0-9a-f]{64})$/i;
const REVIEW_ID = /^arv_[0-9a-f]{32}$/;
/** A dispatch attempt: the claim token the review was handed over under. */
const ATTEMPT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_SUMMARY_LENGTH = 1_000;

function stripAt(reference: string): string {
  return reference.startsWith("@") ? reference.slice(1) : reference;
}

/**
 * Why the instance will not run the agent reviewer for `project`, or `null`
 * when it may. `AGENT_REVIEW_PROJECTS` lists the projects that may, by
 * `namespace/slug` (a leading `@` optional, case-insensitive) or id. Unset or
 * empty is NONE: the reviewer spends the operator's model budget.
 */
export function agentReviewProjectRefusal(
  env: Pick<Env, "AGENT_REVIEW_PROJECTS">,
  project: Pick<ProjectEntry, "id" | "namespace" | "slug">,
): string | null {
  const entries = (env.AGENT_REVIEW_PROJECTS ?? "")
    .split(/[\s,]+/)
    .map((entry) => stripAt(entry.trim().toLowerCase()))
    .filter((entry) => entry !== "");
  const refusal =
    "the agent reviewer is not enabled for this project on this instance; the operator lists the projects that may use it in AGENT_REVIEW_PROJECTS";
  if (entries.length === 0) return refusal;
  if (entries.includes(project.id.toLowerCase())) return null;
  const reference = stripAt(`${project.namespace}/${project.slug}`.toLowerCase());
  return entries.includes(reference) ? null : refusal;
}

/**
 * Ask for an agent review of a promoted change's evaluated revision. Called
 * where the verdict is reported to the pull request, so it fires on promotion
 * and on every re-evaluation of a promoted change. Never throws, never
 * blocks: the review is advisory and comes later.
 */
export async function requestAgentReview(
  env: Partial<Pick<Env, "EVALUATION_QUEUE" | "AGENT_REVIEW_PROJECTS">>,
  change: Pick<Change, "id" | "evaluatedSha" | "githubPrNumber">,
  project: Pick<ProjectEntry, "id" | "namespace" | "slug">,
  logger: Logger,
): Promise<void> {
  if (change.githubPrNumber === undefined || change.evaluatedSha === undefined) return;
  if (agentReviewProjectRefusal(env, project) !== null) return;
  if (env.EVALUATION_QUEUE === undefined) {
    logger.warn("Agent review skipped: this instance has no evaluation queue", {
      changeId: change.id,
    });
    return;
  }
  try {
    await env.EVALUATION_QUEUE.send({
      type: "change.agent_review",
      changeId: change.id,
      evaluatedSha: change.evaluatedSha,
    });
  } catch (error) {
    logger.warn("Agent review request could not be queued", {
      changeId: change.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** A failure the queue consumer may retry; anything else is acked. */
export class AgentReviewJobError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean,
  ) {
    super(message);
  }
}

export type AgentReviewJobOutcome =
  | { status: "dispatched"; reviewId: string; model: string }
  /** Nothing to do, and nothing wrong: off, stale, already reviewed. */
  | { status: "skipped"; reason: string }
  /** Recorded as not run: a budget, a setting or the executor said no. */
  | { status: "refused"; reviewId: string; reason: string };

export interface AgentReviewRow {
  id: string;
  change_id: string;
  project_id: string;
  evaluated_sha: string;
  pr_head_sha: string | null;
  model: string;
  effort: string;
  escalated_by: string | null;
  /**
   * pending: recorded, not yet handed to the executor (a retried request
   * picks it up again). dispatched: the executor took it. The rest are final.
   */
  status: "pending" | "dispatched" | "passed" | "failed" | "errored" | "refused";
  summary: string | null;
  findings_count: number | null;
  requests: number | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  deadline_at: string;
  created_at: string;
  completed_at: string | null;
  /** Set by the report that finished the review, so its spend is written in the same batch. */
  report_token?: string | null;
  /** Set by each delivery that takes up a pending review, so only one of two can claim it. */
  claim_token?: string | null;
  /** When the claim was taken; another delivery may take it once the lease has run out. */
  claimed_at?: string | null;
}

/**
 * How long a delivery holds a pending review before another may take it up.
 * Longer than a dispatch takes (reads, a policy load, a diff and one request
 * to the executor), so a slow delivery is never overtaken while it works.
 */
export const AGENT_REVIEW_CLAIM_LEASE_MS = 5 * 60 * 1000;

/**
 * When a hand-off to the executor is uncertain, one more delivery is queued
 * for this long after it: just past the claim lease, so it can take up the
 * lapsed claim if the executor never took the job (SI-161).
 */
export const AGENT_REVIEW_REDELIVERY_DELAY_SECONDS = AGENT_REVIEW_CLAIM_LEASE_MS / 1000 + 30;

/**
 * Follow-up deliveries queued after uncertain hand-offs for one revision.
 * Past this the review is left to the deadline sweep, which marks it errored.
 */
export const MAX_AGENT_REVIEW_REDELIVERIES = 3;

export function newAgentReviewId(): string {
  return `arv_${crypto.randomUUID().replace(/-/g, "")}`;
}

/**
 * Record a review before it is dispatched. False when the revision already
 * has one, or the change is gone: a delivery that read the change just before
 * its project was deleted must not leave a row the deletion cannot see.
 */
async function insertReview(
  db: D1Database,
  row: Omit<
    AgentReviewRow,
    | "summary"
    | "findings_count"
    | "requests"
    | "input_tokens"
    | "cached_input_tokens"
    | "output_tokens"
    | "cost_usd"
    | "completed_at"
    | "report_token"
  > & { summary?: string },
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO agent_reviews
         (id, change_id, project_id, evaluated_sha, pr_head_sha, model, effort, escalated_by,
          status, summary, deadline_at, created_at, completed_at, claim_token, claimed_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM changes WHERE id = ?)`,
    )
    .bind(
      row.id,
      row.change_id,
      row.project_id,
      row.evaluated_sha,
      row.pr_head_sha,
      row.model,
      row.effort,
      row.escalated_by,
      row.status,
      row.summary ?? null,
      row.deadline_at,
      row.created_at,
      row.status === "pending" || row.status === "dispatched" ? null : row.created_at,
      row.claim_token ?? null,
      row.claimed_at ?? null,
      row.change_id,
    )
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/**
 * Only the delivery holding the claim may finish a pending review. False when
 * it no longer held it: another delivery took the row over, or a report or
 * the deadline sweep finished it first.
 */
async function markNotRun(
  db: D1Database,
  reviewId: string,
  claimToken: string,
  status: "errored" | "refused",
  summary: string,
  at: Date,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE agent_reviews SET status = ?, summary = ?, completed_at = ?
        WHERE id = ? AND status = 'pending' AND claim_token = ?`,
    )
    .bind(status, summary.slice(0, MAX_SUMMARY_LENGTH), at.toISOString(), reviewId, claimToken)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

export async function getAgentReview(
  db: D1Database,
  reviewId: string,
): Promise<AgentReviewRow | null> {
  return (
    (await db
      .prepare("SELECT * FROM agent_reviews WHERE id = ?")
      .bind(reviewId)
      .first<AgentReviewRow>()) ?? null
  );
}

/** Hosts a local `wrangler dev` instance runs on, the only ones allowed plain HTTP. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The callback the executor reports to, or null when this instance has no
 * usable public URL. HTTPS only: the report carries the review's findings and
 * an HMAC signature a listener on the path could replay, so plain HTTP is
 * refused except on a loopback host, where nothing crosses a network.
 */
export function reviewCallbackUrl(env: Pick<Env, "APP_URL">): string | null {
  const configured = env.APP_URL?.trim();
  if (!configured) return null;
  try {
    const url = new URL(configured);
    if (url.username || url.password) return null;
    const loopback = LOOPBACK_HOSTS.has(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
    return `${url.origin}${AGENT_REVIEW_CALLBACK_PATH}`;
  } catch {
    return null;
  }
}

/** Whether an existing row is one an earlier delivery left before dispatch, still in time. */
function resumable(row: Pick<AgentReviewRow, "status" | "deadline_at">, now: Date): boolean {
  return row.status === "pending" && Date.parse(row.deadline_at) > now.getTime();
}

/**
 * Run one queued agent review request. See the module comment for the steps.
 * Returns `skipped` for every "nothing to do", so a request that should not
 * run costs one read and no row.
 */
export async function runAgentReview(
  env: Env,
  logger: Logger,
  message: Pick<AgentReviewQueueMessage, "changeId" | "evaluatedSha" | "redeliveries">,
  now: Date = new Date(),
): Promise<Result<AgentReviewJobOutcome, AgentReviewJobError>> {
  const transient = (what: string) => err(new AgentReviewJobError(what, false));
  const skip = (reason: string) => {
    logger.info("Agent review skipped", { changeId: message.changeId, reason });
    return ok<AgentReviewJobOutcome>({ status: "skipped", reason });
  };
  // `now` is when the delivery started; the reads below (a policy, a diff)
  // take time, so a claim and its lease are stamped with the time they are
  // taken, not the time the delivery began.
  const startedAt = Date.now();
  const clock = () => new Date(now.getTime() + Math.max(0, Date.now() - startedAt));

  const changeResult = await getChange(env.DB, logger, message.changeId);
  if (!changeResult.success) {
    return changeResult.error.code === "NOT_FOUND"
      ? skip("the change no longer exists")
      : transient(changeResult.error.message);
  }
  const change = changeResult.data;
  if (["merged", "rejected", "reverted"].includes(change.status)) {
    return skip(`the change is ${change.status}`);
  }
  if (change.evaluatedSha !== message.evaluatedSha) return skip("the change has a newer revision");
  if (change.githubPrNumber === undefined) return skip("the change has no pull request");
  // The findings are posted to the pull request, anchored to the reviewed
  // revision, and told apart from anyone else's by the verdict comment's
  // author. A review that could post nothing is not run: it would only spend.
  if (change.githubHeadSha !== message.evaluatedSha) {
    return skip("the pull request does not carry the evaluated revision yet");
  }
  // Written just after the verdict comment is posted, so it may lag this
  // message by a moment: retried, never dispatched without it.
  if (change.githubCommentId === undefined) {
    return transient("the change's verdict comment is not recorded yet");
  }
  // A change imported from a pull request on the mirror runs only the CI
  // profile (#420): its code is a stranger's, so it never gets the review
  // profile's model route. A failed lookup is retried, never assumed safe.
  const external = await getExternalPullRequestByChange(env.DB, logger, change.id);
  if (!external.success) return transient(external.error.message);
  if (external.data !== null) {
    return skip("the change came from an imported pull request, which runs CI only");
  }
  // A revision already reviewed costs one read here, not a policy load and a diff.
  // A `pending` row is one an earlier delivery recorded and never handed to
  // the executor (it failed or stopped in between): this delivery takes it up.
  let existing: Pick<AgentReviewRow, "id" | "status" | "deadline_at" | "claim_token"> | null;
  try {
    existing = await env.DB.prepare(
      "SELECT id, status, deadline_at, claim_token FROM agent_reviews WHERE change_id = ? AND evaluated_sha = ?",
    )
      .bind(change.id, message.evaluatedSha)
      .first<Pick<AgentReviewRow, "id" | "status" | "deadline_at" | "claim_token">>();
  } catch (error) {
    return transient(error instanceof Error ? error.message : String(error));
  }
  if (existing && !resumable(existing, now)) {
    return skip("this revision already has an agent review");
  }

  const projectResult = await projectForChange(env.STATE, change, logger);
  if (!projectResult.success) {
    return projectResult.error.code === "NOT_FOUND"
      ? skip("the project no longer exists")
      : transient(projectResult.error.message);
  }
  const project = projectResult.data;
  const refusal = agentReviewProjectRefusal(env, project);
  if (refusal !== null) return skip(refusal);

  const workspaceResult = await getWorkspace(env.STATE, project.id, change.workspace, logger);
  if (!workspaceResult.success) {
    return workspaceResult.error.code === "NOT_FOUND"
      ? skip("the workspace no longer exists")
      : transient(workspaceResult.error.message);
  }
  const [projectToken, workspaceToken] = await Promise.all([
    freshRepoToken(env.ARTIFACTS, project.remote, "read", logger),
    freshRepoToken(env.ARTIFACTS, workspaceResult.data.remote, "read", logger),
  ]);
  if (!projectToken.success || !workspaceToken.success) {
    return transient("a read token for the repositories could not be minted");
  }

  // The base branch's policy, never the change's: a change cannot turn its
  // own reviewer on, choose its model or raise its budget.
  const branch = projectDefaultBranch(project);
  const policy = await loadPolicy(
    project.remote,
    projectToken.data,
    logger,
    branch,
    llmProviderCatalog(env, logger),
    { artifacts: env.ARTIFACTS },
  );
  const settings: AgentReviewSettings | undefined = policy.review?.agent;
  if (policy.configError) return skip("the project's policy is invalid");
  if (settings === undefined || !settings.enabled) {
    return skip("review.agent is not enabled in the project's policy");
  }

  const diffResult = await getDiffBetweenReposPreferNative(
    env.ARTIFACTS,
    project.remote,
    projectToken.data,
    workspaceResult.data.remote,
    workspaceToken.data,
    logger,
    branch,
  );
  if (!diffResult.success) return transient(diffResult.error.message);
  if (diffResult.data.workspaceOid !== message.evaluatedSha) {
    return skip("the workspace has moved past the evaluated revision");
  }
  const diff = diffResult.data.diff;
  const choice = chooseAgentModel(settings, changedPaths(diff));

  const timeoutSeconds = settings.timeoutMinutes * 60;
  const claimedAtDate = clock();
  const deadline = new Date(
    claimedAtDate.getTime() + reviewJobAllowanceMs(timeoutSeconds),
  ).toISOString();
  let reviewId: string;
  // A delivery holds the row by its claim token while it works on it. Another
  // delivery may take it only when no one holds it (released after a failure)
  // or the holder's lease has run out (it stopped without releasing), so a
  // revision is never handed to the executor twice at once.
  const claimToken = crypto.randomUUID();
  const claimedAt = claimedAtDate.toISOString();
  if (existing) {
    // Resumed with this delivery's model choice, so the row prices the report
    // with the model the executor is actually given.
    const claimed = await env.DB.prepare(
      `UPDATE agent_reviews
          SET deadline_at = ?, claim_token = ?, claimed_at = ?, model = ?, effort = ?, escalated_by = ?
        WHERE id = ? AND status = 'pending'
          AND (claim_token IS NULL OR claimed_at IS NULL OR claimed_at < ?)`,
    )
      .bind(
        deadline,
        claimToken,
        claimedAt,
        choice.model,
        choice.effort,
        choice.escalatedBy ?? null,
        existing.id,
        new Date(claimedAtDate.getTime() - AGENT_REVIEW_CLAIM_LEASE_MS).toISOString(),
      )
      .run()
      .then((result) => (result.meta?.changes ?? 0) > 0)
      .catch(() => null);
    if (claimed === null) return transient("the pending review could not be claimed");
    if (!claimed) return skip("another delivery is handling this revision's agent review");
    reviewId = existing.id;
  } else {
    reviewId = newAgentReviewId();
    const inserted = await insertReview(env.DB, {
      id: reviewId,
      change_id: change.id,
      project_id: project.id,
      evaluated_sha: message.evaluatedSha,
      pr_head_sha: change.githubHeadSha ?? null,
      model: choice.model,
      effort: choice.effort,
      escalated_by: choice.escalatedBy ?? null,
      status: "pending",
      deadline_at: deadline,
      created_at: claimedAt,
      claim_token: claimToken,
      claimed_at: claimedAt,
    }).catch((error: unknown) => {
      logger.warn("Agent review could not be recorded", {
        changeId: change.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
    if (inserted === null) return transient("the review could not be recorded");
    if (!inserted) return skip("this revision already has an agent review, or its change is gone");
  }

  // Released in `finally` if the executor never took the job.
  let handedOff = false;
  try {
    // Until the executor takes the job the row stays `pending`, so a failure
    // from here on (a thrown budget read, a refusal that could not be written)
    // is retried and the next delivery picks the same row up again.
    const notRun = async (status: "errored" | "refused", reason: string) => {
      let held: boolean;
      try {
        held = await markNotRun(env.DB, reviewId, claimToken, status, reason, clock());
      } catch (error) {
        return transient(
          `the review could not be marked ${status}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (!held) return skip("another delivery took over this revision's agent review");
      logger.warn("Agent review not run", { changeId: change.id, reviewId, reason });
      return ok<AgentReviewJobOutcome>({ status: "refused", reviewId, reason });
    };

    // The operator's budgets, the same ones Stratum Review spends against,
    // checked for the most this review could cost.
    const budgetConfig = reviewBudgetConfig(env, logger);
    const subject = {
      projectId: project.id,
      namespace: project.namespace,
      projectName: projectDisplayName(project),
    };
    const estimate = usdForUsage(
      agentPriceKey(choice.model),
      worstCaseUsage(settings.maxInputTokens),
      budgetConfig.prices,
    );
    const decision = await checkReviewBudget(env.DB, logger, budgetConfig, subject, estimate, now);
    // A ledger that could not be read is retried; only a reached cap is a refusal.
    if (!decision.admitted && decision.unreadable) {
      return transient("the AI review budget could not be checked");
    }
    if (!decision.admitted) return await notRun("refused", decision.reason);

    const executor = ciExecutorConfig(env);
    if (executor.status !== "configured") return await notRun("refused", executor.reason);
    const callbackUrl = reviewCallbackUrl(env);
    if (callbackUrl === null) {
      return await notRun(
        "refused",
        "this instance has no public URL to give the CI executor; the operator must set APP_URL",
      );
    }
    const headTreeSha = diffResult.data.workspaceTreeOid;
    if (!headTreeSha)
      return await notRun("errored", "the evaluated revision has no recorded tree id");

    // Read scope, minted per job, sent only inside the signed request, and used
    // by the executor outside the container to fetch the base commit.
    const repoToken = await freshRepoToken(env.ARTIFACTS, project.remote, "read", logger);
    if (!repoToken.success) return await notRun("errored", "a read token could not be minted");
    const origin = new URL(callbackUrl).origin;
    const repository = repositorySpec(project.remote, repoToken.data, now);

    // The reads since the claim may have been slow: hand the job over only if
    // this delivery still holds the row, and restart its lease for the send.
    const stillHeld = await env.DB.prepare(
      "UPDATE agent_reviews SET claimed_at = ? WHERE id = ? AND status = 'pending' AND claim_token = ?",
    )
      .bind(clock().toISOString(), reviewId, claimToken)
      .run()
      .then((result) => (result.meta?.changes ?? 0) > 0)
      .catch(() => null);
    if (stillHeld === null) return transient("the review's claim could not be checked");
    if (!stillHeld) return skip("another delivery took over this revision's agent review");

    const failure = await submitReviewJob(executor, logger, {
      event: "review.requested",
      reviewId,
      // The report must name this attempt, so a late report from an earlier
      // hand-off cannot finish the row or be priced at this attempt's model.
      attemptId: claimToken,
      changeId: change.id,
      project: projectDisplayName(project),
      projectId: project.id,
      baseSha: diffResult.data.mergeBaseOid,
      headSha: message.evaluatedSha,
      headTreeSha,
      diff,
      callbackUrl,
      deadline,
      job: {
        profile: "review",
        origin: "project",
        timeoutSeconds,
        allowHosts: [],
        repository,
        logUrl: `${origin}/${stripAt(project.namespace)}/${project.slug}/changes/${encodeURIComponent(change.id)}`,
        model: choice.model,
        effort: choice.effort,
        brief: AGENT_REVIEW_BRIEF,
        context: agentReviewContext(change),
        notes: settings.notes,
        maxInputTokens: settings.maxInputTokens,
        maxRequests: settings.maxRequests,
      },
    });
    // A busy or unreachable executor is retried with the row still pending;
    // only a definite refusal is final. When the executor may have taken the
    // job (a timeout, a 5xx, or a connection lost after the request went out),
    // this delivery keeps its claim, so nothing sends it again until the lease
    // runs out; a report naming this attempt still finishes the row.
    if (failure?.uncertain) {
      handedOff = true;
      // The queue's own retries all land inside the lease and are skipped, so
      // without this nothing would try again once it ran out, and a job the
      // executor never got would sit pending until the deadline sweep (SI-161).
      const redeliveries = message.redeliveries ?? 0;
      if (env.EVALUATION_QUEUE !== undefined && redeliveries < MAX_AGENT_REVIEW_REDELIVERIES) {
        const queued = await env.EVALUATION_QUEUE.send(
          {
            type: "change.agent_review",
            changeId: message.changeId,
            evaluatedSha: message.evaluatedSha,
            redeliveries: redeliveries + 1,
          },
          { delaySeconds: AGENT_REVIEW_REDELIVERY_DELAY_SECONDS },
        ).then(
          () => true,
          () => false,
        );
        if (queued) {
          logger.warn("Agent review hand-off uncertain; queued a delivery for after the lease", {
            changeId: change.id,
            reviewId,
            reason: failure.reason,
            redelivery: redeliveries + 1,
          });
          return ok<AgentReviewJobOutcome>({
            status: "skipped",
            reason: `the review may not have reached the CI executor (${failure.reason}); it is tried again once this delivery's claim runs out`,
          });
        }
      }
    }
    if (failure?.retryable) {
      return transient(`the review could not be handed to the CI executor: ${failure.reason}`);
    }
    if (failure !== null) return await notRun("errored", failure.reason);
    handedOff = true;

    // The executor has it. A failed write here leaves the row `pending`, which
    // a report still finishes; returning success keeps it from being sent twice.
    await env.DB.prepare(
      "UPDATE agent_reviews SET status = 'dispatched', deadline_at = ? WHERE id = ? AND status = 'pending' AND claim_token = ?",
    )
      .bind(deadline, reviewId, claimToken)
      .run()
      .catch((error: unknown) => {
        logger.warn("Agent review dispatched but not marked so", {
          reviewId,
          error: error instanceof Error ? error.message : String(error),
        });
      });

    logger.info("Agent review dispatched", {
      changeId: change.id,
      reviewId,
      model: choice.model,
      effort: choice.effort,
      ...(choice.escalatedBy !== undefined ? { escalatedBy: choice.escalatedBy } : {}),
    });
    return ok({ status: "dispatched", reviewId, model: choice.model });
  } finally {
    if (!handedOff) {
      await env.DB.prepare(
        "UPDATE agent_reviews SET claim_token = NULL WHERE id = ? AND claim_token = ? AND status = 'pending'",
      )
        .bind(reviewId, claimToken)
        .run()
        .catch(() => undefined);
    }
  }
}

/**
 * How long past its deadline a review still waits for a late report (a
 * callback the executor is retrying) before the sweep gives it up.
 */
export const AGENT_REVIEW_REPORT_GRACE_MS = 60 * 60 * 1000;

/**
 * Finish the reviews that will never finish themselves, so none shows as
 * waiting forever: a `pending` or `dispatched` row whose report has not come
 * an hour past its deadline becomes `errored`. A pending row gets the same
 * hour as a dispatched one, since it may have been handed over though no
 * acceptance came back (or the write marking it dispatched failed), and its
 * report is still accepted until then. A delivery working on a pending row
 * holds a deadline in the future, so the sweep never takes a row from under
 * it. Rides the 5-minute evaluation sweep; the table holds one row per
 * reviewed revision.
 */
export async function sweepExpiredAgentReviews(
  env: Pick<Env, "DB">,
  logger: Logger,
  now: Date = new Date(),
): Promise<{ pending: number; dispatched: number }> {
  const at = now.toISOString();
  const cutoff = new Date(now.getTime() - AGENT_REVIEW_REPORT_GRACE_MS).toISOString();
  const [pending, dispatched] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE agent_reviews SET status = 'errored', summary = ?, completed_at = ?
        WHERE status = 'pending' AND deadline_at < ?`,
    ).bind("No report on the review came before its deadline.", at, cutoff),
    env.DB.prepare(
      `UPDATE agent_reviews SET status = 'errored', summary = ?, completed_at = ?
        WHERE status = 'dispatched' AND deadline_at < ?`,
    ).bind("The CI executor did not report on the review before its deadline.", at, cutoff),
  ]);
  const counts = {
    pending: pending?.meta?.changes ?? 0,
    dispatched: dispatched?.meta?.changes ?? 0,
  };
  if (counts.pending + counts.dispatched > 0) {
    logger.warn("Agent reviews given up past their deadline", counts);
  }
  return counts;
}

// --------------------------------------------------------------------- report

export type AgentReviewReportOutcome =
  /** Missing, malformed or wrong signature, or no executor configured. One answer for all. */
  | { kind: "unauthenticated" }
  | { kind: "invalid"; message: string }
  /** Signed and well-formed, but no review is waiting for it. */
  | { kind: "conflict"; message: string }
  | { kind: "ok"; status: AgentReviewRow["status"]; posted: number }
  | { kind: "error"; message: string };

interface AgentReviewReport {
  changeId: string;
  headSha: string;
  /** The dispatch attempt the report is for: the claim it was sent under. */
  attemptId: string;
  status: "passed" | "failed" | "errored";
  summary: string;
  findings: ReturnType<typeof normalizeAgentFindings>;
  usage: { requests: number; inputTokens: number; cachedInputTokens: number; outputTokens: number };
  capped?: string;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseReport(raw: string, reviewId: string): AgentReviewReport | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "body is not valid JSON";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return "body must be a JSON object";
  }
  const body = parsed as Record<string, unknown>;
  // The signature covers the body and the body names the review: a report
  // signed for one review cannot be replayed at another's URL.
  if (body.reviewId !== reviewId) return "reviewId must equal the review id in the URL";
  if (typeof body.changeId !== "string" || typeof body.headSha !== "string") {
    return "changeId and headSha are required";
  }
  if (typeof body.attemptId !== "string" || !ATTEMPT_ID.test(body.attemptId)) {
    return "attemptId must be the attempt id the review was dispatched with";
  }
  if (body.status !== "passed" && body.status !== "failed" && body.status !== "errored") {
    return "status must be passed, failed or errored";
  }
  // The cost is computed from these, so a report that leaves them out or gets
  // them wrong is refused rather than read as a free review. The executor
  // always sends all four, zeros for a job that made no model call.
  const usage = body.usage as Record<string, unknown> | null | undefined;
  if (
    typeof usage !== "object" ||
    usage === null ||
    Array.isArray(usage) ||
    !isCount(usage.requests) ||
    !isCount(usage.inputTokens) ||
    !isCount(usage.cachedInputTokens) ||
    !isCount(usage.outputTokens)
  ) {
    return "usage must give requests, inputTokens, cachedInputTokens and outputTokens as non-negative integers";
  }
  // Cached tokens are a part of the input, so more of them than input is a
  // report that cannot be right; read as is, it would price everything at
  // the cache discount.
  if (usage.cachedInputTokens > usage.inputTokens) {
    return "usage.cachedInputTokens must not be more than usage.inputTokens";
  }
  const inputTokens = usage.inputTokens;
  const cachedInputTokens = usage.cachedInputTokens;
  return {
    changeId: body.changeId,
    headSha: body.headSha,
    attemptId: body.attemptId,
    status: body.status,
    summary: typeof body.summary === "string" ? body.summary.slice(0, MAX_SUMMARY_LENGTH) : "",
    findings: body.status === "passed" ? normalizeAgentFindings(body.findings) : [],
    usage: {
      requests: usage.requests,
      inputTokens,
      cachedInputTokens,
      outputTokens: usage.outputTokens,
    },
    ...(typeof body.capped === "string" ? { capped: body.capped.slice(0, 300) } : {}),
  };
}

/**
 * Verify and apply the executor's report on one review.
 *
 * Nothing about the review, not even that it exists, is read until the
 * signature over the raw body verifies with the instance's executor secret.
 * Then: the review must be one still waiting (a terminal review is never
 * reopened, so a replay changes nothing), and the body must name its change
 * and revision. The review's final state and its cost against the budgets are
 * written in one D1 batch, so either both land or neither does and the
 * executor's retry applies the report again; a replay finds the review final
 * and records nothing. Posting the findings is best-effort.
 */
export async function applyAgentReviewReport(
  env: Env,
  logger: Logger,
  args: { reviewId: string; rawBody: string; signatureHeader: string | undefined; now?: Date },
): Promise<AgentReviewReportOutcome> {
  const executor = ciExecutorConfig(env);
  if (executor.status !== "configured") return { kind: "unauthenticated" };
  const presented = SIGNATURE_PATTERN.exec(args.signatureHeader ?? "")?.[1]?.toLowerCase();
  if (presented === undefined) return { kind: "unauthenticated" };
  const expected = await hmacSha256Hex(executor.secret, args.rawBody);
  if (!constantTimeEqual(presented, expected)) {
    logger.warn("Agent review report refused: signature mismatch");
    return { kind: "unauthenticated" };
  }
  if (!REVIEW_ID.test(args.reviewId)) return { kind: "invalid", message: "not a review id" };

  const report = parseReport(args.rawBody, args.reviewId);
  if (typeof report === "string") return { kind: "invalid", message: report };

  const now = args.now ?? new Date();
  let row: AgentReviewRow | null;
  try {
    row = await getAgentReview(env.DB, args.reviewId);
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
  if (row === null) return { kind: "conflict", message: "no such review" };
  if (row.change_id !== report.changeId || row.evaluated_sha !== report.headSha) {
    return { kind: "invalid", message: "the report names another change or revision" };
  }
  if (row.status !== "dispatched" && row.status !== "pending") {
    return { kind: "conflict", message: `the review is already ${row.status}` };
  }
  // A report from an earlier hand-off, after the row was dispatched again
  // (possibly with another model), is not this attempt's and spends nothing.
  if (row.claim_token !== report.attemptId) {
    return { kind: "conflict", message: "the report is for an earlier dispatch of this review" };
  }

  const budgetConfig = reviewBudgetConfig(env, logger);
  const cost = usdForUsage(
    agentPriceKey(row.model),
    {
      inputTokens: report.usage.inputTokens,
      cachedInputTokens: report.usage.cachedInputTokens,
      outputTokens: report.usage.outputTokens,
    },
    budgetConfig.prices,
  );
  const summary = report.capped
    ? `${report.summary} (${report.capped})`.slice(0, MAX_SUMMARY_LENGTH)
    : report.summary;
  // The change says which project it is in; the row keeps only the id.
  const changeResult = await getChange(env.DB, logger, row.change_id).catch(() => null);
  const change = changeResult?.success ? changeResult.data : null;
  const projectResult =
    change !== null ? await projectForChange(env.STATE, change, logger).catch(() => null) : null;
  const project = projectResult?.success ? projectResult.data : null;
  const subject = {
    projectId: row.project_id,
    // Unknown only if the project was deleted mid-review: the daily cap then
    // counts it as an ordinary project's, the stricter reading.
    namespace: project?.namespace ?? "",
    projectName: project ? projectDisplayName(project) : row.project_id,
  };

  // This report's mark on the row: the spend upserts run only where the
  // UPDATE before them in the batch set it, so a report that lost a race
  // with another spends nothing.
  const reportToken = crypto.randomUUID();
  const spend = guardedSpendStatements(env.DB, subject, cost, now, {
    sql: "EXISTS (SELECT 1 FROM agent_reviews WHERE id = ? AND report_token = ?)",
    binds: [row.id, reportToken],
  });
  let crossings: ReturnType<typeof spendCrossings> = [];
  try {
    const finish = env.DB.prepare(
      `UPDATE agent_reviews
          SET status = ?, summary = ?, findings_count = ?, requests = ?, input_tokens = ?,
              cached_input_tokens = ?, output_tokens = ?, cost_usd = ?, completed_at = ?,
              report_token = ?
        WHERE id = ? AND status IN ('pending', 'dispatched') AND claim_token = ?`,
    ).bind(
      report.status,
      summary,
      report.status === "passed" ? report.findings.length : null,
      report.usage.requests,
      report.usage.inputTokens,
      report.usage.cachedInputTokens,
      report.usage.outputTokens,
      cost,
      now.toISOString(),
      reportToken,
      row.id,
      report.attemptId,
    );
    const results = await env.DB.batch(
      spend === null ? [finish] : [finish, spend.platform, spend.project],
    );
    if ((results[0]?.meta?.changes ?? 0) === 0) {
      return { kind: "conflict", message: "the review is no longer waiting for a report" };
    }
    if (spend !== null) {
      const total = (index: number): number | null => {
        const first = results[index]?.results?.[0] as { usd_micros?: unknown } | undefined;
        return typeof first?.usd_micros === "number" ? first.usd_micros : null;
      };
      crossings = spendCrossings(budgetConfig, subject, spend.micros, total(1), total(2), now);
    }
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }

  await announceCrossings(env, logger, subject, crossings);
  logger.info("Agent review finished", {
    reviewId: row.id,
    changeId: row.change_id,
    status: report.status,
    model: row.model,
    findings: report.findings.length,
    costUsd: Number(cost.toFixed(4)),
    ...report.usage,
  });

  let posted = 0;
  if (report.status === "passed" && project !== null && change !== null) {
    posted = await postAgentFindings(env, logger, row, change, project, report.findings);
  }
  return { kind: "ok", status: report.status, posted };
}

/**
 * Post a finished review's findings to the change's pull request, as an
 * inline review in the agent's own voice (see `AGENT_REVIEW_VOICE`). Only
 * while the pull request's head IS the reviewed revision, read from GitHub
 * just before posting: findings about an older revision would land on code
 * that has moved. When the base branch's policy turns inline comments off
 * (`review.inlineComments: false`), or cannot be read, the findings go in the
 * review's body and no thread is opened. Returns how many were posted.
 */
async function postAgentFindings(
  env: Env,
  logger: Logger,
  row: AgentReviewRow,
  change: Change,
  project: ProjectEntry,
  findings: ReturnType<typeof normalizeAgentFindings>,
): Promise<number> {
  try {
    if (change.evaluatedSha !== row.evaluated_sha) return 0;
    // The reviewed revision is the commit the findings anchor to: posted only
    // while the pull request still has it as its head.
    const commitSha = row.evaluated_sha;
    if (change.githubHeadSha !== commitSha) return 0;
    // Who Stratum is on GitHub is read from its own verdict comment, as
    // Stratum Review does; without one there is nothing to tell our threads by.
    if (!change.githubPrNumber || !change.githubCommentId) return 0;
    const projectRepo = resolveGitHubRepo(project);
    if (!projectRepo) return 0;
    const owner = change.githubOwner ?? projectRepo.owner;
    const repo = change.githubRepo ?? projectRepo.repo;
    const token = await resolveGitHubToken(
      env,
      { owner, repo, principal: projectPrincipal(project), project },
      logger,
    );
    if (!token.success) {
      logger.warn("Agent review findings not posted: no GitHub credential", {
        reviewId: row.id,
        error: token.error.message,
      });
      return 0;
    }
    const client = new GitHubClient(token.data.token, logger);
    // Read before the head check, so that check sits right before the post:
    // GitHub has no conditional create, so the gap can only be kept short.
    const bodyOnly = !(await inlineCommentsOn(env, logger, project));
    // The stored head lags a push by a webhook; GitHub's own answer decides.
    const pull = await client.getPullRequest(owner, repo, change.githubPrNumber);
    const liveHead = pull.success
      ? (pull.data as { head?: { sha?: unknown } } | null)?.head?.sha
      : undefined;
    if (liveHead !== commitSha) {
      logger.info(
        "Agent review findings not posted: the pull request is not on the reviewed revision",
        {
          reviewId: row.id,
          ...(pull.success ? {} : { error: pull.error }),
        },
      );
      return 0;
    }
    const outcome = await postInlineReview(
      {
        client,
        owner,
        repo,
        pullNumber: change.githubPrNumber,
        commitSha,
        evaluation: {
          score: 1,
          passed: true,
          results: [
            {
              evaluatorType: AGENT_REVIEW_VOICE.evaluator,
              score: 1,
              passed: true,
              reason: `Agent review by ${row.model}: ${findings.length} finding${findings.length === 1 ? "" : "s"}`,
              issues: findings.map(agentFindingLine),
            },
          ],
        },
        summaryCommentId: change.githubCommentId,
        voice: AGENT_REVIEW_VOICE,
        bodyOnly,
      },
      logger,
    );
    return outcome.posted + (outcome.unplaced ?? 0) + (outcome.listed ?? 0);
  } catch (error) {
    logger.warn("Posting agent review findings threw", {
      reviewId: row.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}

/**
 * Whether the base branch's policy leaves inline comments on. A policy that
 * cannot be read counts as off: the findings then go in the review's body,
 * which opens no thread a person would have to close.
 */
async function inlineCommentsOn(env: Env, logger: Logger, project: ProjectEntry): Promise<boolean> {
  const token = await freshRepoToken(env.ARTIFACTS, project.remote, "read", logger);
  if (!token.success) return false;
  try {
    const policy = await loadPolicy(
      project.remote,
      token.data,
      logger,
      projectDefaultBranch(project),
      llmProviderCatalog(env, logger),
      { artifacts: env.ARTIFACTS },
    );
    if (policy.configError) return false;
    return policy.review?.inlineComments !== false;
  } catch {
    return false;
  }
}

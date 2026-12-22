/**
 * GitHub Sync — Outbound evaluation reporting ("layer over GitHub" mode).
 *
 * After an evaluation completes for a change whose project is GitHub-connected
 * and which has a linked PR, the verdict is reported to GitHub as:
 *   - a PR comment (upserted — a re-evaluation edits the prior comment via the
 *     stored `changes.github_comment_id` instead of posting a new one),
 *   - the AI review's findings as an inline review that comments, never blocks
 *     (`./inline-review.ts`, SI-35), and
 *   - a commit status with context "stratum/evaluation".
 *
 * Project identity lives in KV (`ProjectEntry`) — there is no `projects` D1
 * table — so callers pass the resolved project entry / owner+repo instead of
 * this module joining a phantom table. The credential comes from
 * `resolveGitHubToken` — the GitHub App's installation token for the repo, else
 * the instance-wide `env.GITHUB_TOKEN` — the same decision the PR-promotion
 * route makes (the per-user OAuth tokens in the `users` table are not used here).
 *
 * Reporting is best-effort by contract (like `recordAudit`): a GitHub failure
 * must never fail the evaluation that produced the verdict.
 */

import type { D1Database } from "@cloudflare/workers-types";
import {
  outcomeToStore,
  type ReviewOutcome,
  type ReviewOutcomeKind,
  reviewOutcome,
  type StoredReviewOutcome,
} from "../evaluation/advisory";
import { NO_POLICY_LINE, POLICY_DOCS_URL } from "../evaluation/policy-notice";
import {
  parseCheckIssue,
  REVIEW_CHECK_STATUS_PREFIX,
  type ReviewCheckResult,
} from "../evaluation/review-checks";
import type { EvalResult, InlineReviewSetting } from "../evaluation/types";
import { emitEvent } from "../queue/events";
import { requestAgentReview } from "../services/agent-review";
import { parseRepoUrl } from "../storage/git-providers";
import { projectPrincipal } from "../storage/github-installations";
import type { Change, Env, ProjectEntry } from "../types";
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { evalReasonForViewer } from "../utils/reader-views";
import { err, ok, type Result } from "../utils/result";
import { type GitHubAuthEnv, resolveGitHubToken } from "./app-auth";
import { GitHubClient } from "./client";
import { findingsPosted, postInlineReview } from "./inline-review";

/** The commit-status context Stratum reports evaluation verdicts under. */
export const EVALUATION_STATUS_CONTEXT = "stratum/evaluation";

export interface EvaluatorRunReport {
  evaluatorType: string;
  score: number;
  passed: boolean;
  reason: string;
  /** What the evaluator found, most severe first for the `llm` gate (SI-30). */
  issues?: string[];
  /** False when the policy turned inline review comments off (SI-62). */
  inlineReview?: InlineReviewSetting;
  /** What an AI review came to (SI-114), when known; read before the reason. */
  outcome?: StoredReviewOutcome;
}

export interface EvaluationReport {
  score: number;
  passed: boolean;
  results: EvaluatorRunReport[];
  /** The base branch had no policy file, so only the default gates ran (SI-228). */
  policyAbsent?: boolean;
}

/**
 * Shape an aggregate verdict + per-evaluator runs (as produced by
 * `runEvaluation` in the change flow) into the report the GitHub sync posts.
 */
export function buildEvaluationReport(
  evalResult: { score: number; passed: boolean },
  evalRuns: Array<{
    evaluatorType: string;
    result: {
      score: number;
      passed: boolean;
      reason: string;
      issues?: string[];
      inlineReview?: InlineReviewSetting;
      incomplete?: EvalResult["incomplete"];
      advisory?: EvalResult["advisory"];
      pending?: EvalResult["pending"];
    };
  }>,
  policyAbsent = false,
): EvaluationReport {
  return {
    ...(policyAbsent ? { policyAbsent: true } : {}),
    score: evalResult.score,
    passed: evalResult.passed,
    results: evalRuns.map(({ evaluatorType, result }) => {
      const outcome = outcomeToStore(evaluatorType, result);
      return {
        evaluatorType,
        score: result.score,
        passed: result.passed,
        reason: result.reason,
        ...(result.issues && result.issues.length > 0 ? { issues: result.issues } : {}),
        ...(result.inlineReview !== undefined ? { inlineReview: result.inlineReview } : {}),
        ...(outcome !== null ? { outcome } : {}),
      };
    }),
  };
}

/**
 * The report for a change's most recent evaluation, rebuilt from what was
 * stored: the change's aggregate verdict and the runs of its latest round.
 *
 * Used when a change is promoted. Evaluation usually finishes before the pull
 * request exists, and a verdict is only posted to a linked pull request, so
 * without this a promoted pull request never shows the verdict that let it be
 * promoted. Null when the change has no recorded verdict.
 *
 * "Latest round" groups runs by `roundId`, falling back to `ranAt` for rows
 * written before rounds existed, the same key the merge gate and the change
 * page compare.
 *
 * With `of.runId`, the round is that evaluation run's own (`roundOfRun`), not
 * the latest: the aggregate verdict on the row is that run's, and pairing it
 * with another run's results would misreport both. Null when no stored round
 * belongs to the run.
 */
export function latestEvaluationReport(
  change: Pick<Change, "evalScore" | "evalPassed" | "policyAbsent">,
  runs: ReadonlyArray<{
    evaluatorType: string;
    score: number;
    passed: boolean;
    reason: string;
    issues?: string[];
    inlineReview?: InlineReviewSetting;
    outcome?: StoredReviewOutcome;
    ranAt: string;
    roundId?: string;
  }>,
  of?: { runId: string },
): EvaluationReport | null {
  if (change.evalScore === undefined || change.evalPassed === undefined) return null;
  let latestKey: string | undefined;
  for (const run of runs) {
    const key = run.roundId ?? run.ranAt;
    if (of !== undefined && !roundOfRun(run.roundId, of.runId)) continue;
    if (latestKey === undefined || key.localeCompare(latestKey) > 0) latestKey = key;
  }
  if (latestKey === undefined && of !== undefined) return null;
  return {
    // Carried over so a comment rewritten on promotion keeps the notice (SI-228).
    ...(change.policyAbsent === true ? { policyAbsent: true } : {}),
    score: change.evalScore,
    passed: change.evalPassed,
    results: runs
      .filter((run) => (run.roundId ?? run.ranAt) === latestKey)
      .map(({ evaluatorType, score, passed, reason, issues, inlineReview, outcome }) => ({
        evaluatorType,
        score,
        passed,
        reason,
        ...(issues && issues.length > 0 ? { issues } : {}),
        ...(inlineReview !== undefined ? { inlineReview } : {}),
        ...(outcome !== undefined ? { outcome } : {}),
      })),
  };
}

/**
 * Whether a stored round was recorded by this evaluation run. A round written
 * with its run's verdict ends in `#<run id>`; older rounds end in a random id
 * and belong to no run.
 */
export function roundOfRun(roundId: string | undefined, runId: string): boolean {
  return roundId?.endsWith(`#${runId}`) === true;
}

/**
 * Resolve the GitHub owner/repo a project is connected to, or null when the
 * project has no GitHub source (pure-Stratum projects, or projects on another
 * provider). Identity comes from the KV project entry, never from D1.
 */
export function resolveGitHubRepo(project: ProjectEntry): { owner: string; repo: string } | null {
  if (project.sourceProvider !== undefined && project.sourceProvider !== "github") {
    return null;
  }

  const url = project.sourceUrl ?? project.githubUrl;
  if (url) {
    const parsed = parseRepoUrl(url);
    // A URL that parses to a non-GitHub provider (e.g. GitLab, Bitbucket) means
    // this project's actual source isn't GitHub — don't fall through to the
    // owner/repo fields below, which could be stale data from a prior provider.
    if (parsed) {
      return parsed.provider === "github"
        ? { owner: parsed.info.owner, repo: parsed.info.repo }
        : null;
    }
  }

  // Fall back to explicit owner/repo fields (set by imports) when no parseable
  // URL is present.
  const owner = project.sourceOwner ?? project.githubOwner;
  const repo = project.sourceRepo ?? project.githubRepo;
  if (owner && repo) return { owner, repo };

  return null;
}

export interface PostEvaluationCommentOpts {
  change: Change;
  owner: string;
  repo: string;
  /** GitHub credential from `resolveGitHubToken` (installation token or PAT). */
  githubToken: string;
  evaluation: EvaluationReport;
}

/**
 * Post the evaluation verdict as a comment on the change's linked PR.
 * Upserts: when `change.githubCommentId` is set, the existing comment is
 * edited; otherwise a new comment is created and its id stored on the change
 * row so the next evaluation edits it instead of spamming a new comment.
 */
export async function postEvaluationComment(
  db: D1Database,
  opts: PostEvaluationCommentOpts,
  logger: Logger,
): Promise<Result<{ commentId: number }, AppError>> {
  const { change, owner, repo, githubToken, evaluation } = opts;

  if (!change.githubPrNumber) {
    return err(new AppError("Change has no associated GitHub PR", "INVALID_STATE", 400));
  }

  const client = new GitHubClient(githubToken, logger);
  const body = buildEvaluationComment(evaluation);

  // Upsert: edit the prior verdict comment on re-evaluation.
  if (change.githubCommentId !== undefined) {
    const updateResult = await client.updateComment({
      owner,
      repo,
      comment_id: change.githubCommentId,
      body,
    });
    if (updateResult.success) {
      logger.info("Updated evaluation comment on GitHub PR", {
        changeId: change.id,
        commentId: change.githubCommentId,
      });
      return ok({ commentId: change.githubCommentId });
    }
    // The stored comment may have been deleted on GitHub — fall through and
    // post a fresh one rather than losing the verdict.
    logger.warn("Could not update existing evaluation comment; posting a new one", {
      changeId: change.id,
      commentId: change.githubCommentId,
      error: updateResult.error,
    });
  }

  const createResult = await client.postComment({
    owner,
    repo,
    issue_number: change.githubPrNumber,
    body,
  });
  if (!createResult.success) {
    return err(new AppError(`Failed to post comment: ${createResult.error}`, "GITHUB_ERROR", 502));
  }

  // Best-effort: losing the id only means the next evaluation posts a fresh
  // comment instead of editing this one.
  try {
    await db
      .prepare("UPDATE changes SET github_comment_id = ? WHERE id = ?")
      .bind(createResult.id, change.id)
      .run();
  } catch (error) {
    logger.warn("Failed to store GitHub comment id on change", {
      changeId: change.id,
      commentId: createResult.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  logger.info("Posted evaluation comment on GitHub PR", {
    changeId: change.id,
    commentId: createResult.id,
  });
  return ok({ commentId: createResult.id });
}

export interface SyncChangeStatusOpts {
  change: Change;
  owner: string;
  repo: string;
  /** GitHub credential from `resolveGitHubToken` (installation token or PAT). */
  githubToken: string;
  /** With `results`, a status is also set for each named review check (SI-61). */
  evaluation: Pick<EvaluationReport, "score" | "passed"> &
    Partial<Pick<EvaluationReport, "results">>;
  targetUrl?: string;
}

/**
 * Whether the change's evaluated revision is one its pull request does not
 * carry yet: a promoted change re-evaluated for follow-up commits (Stratum
 * issue #2). Every path that publishes a revision (opening the pull request,
 * re-pushing to it, and a promotion held back by a pending run) records it as
 * `githubHeadSha`, and the pull request webhook keeps it current, so the two
 * differ only when the verdict is about commits the pull request's head is
 * not. Keyed on `githubHeadSha` alone, not `promotedAt`: a pull request first
 * linked by a held-back promotion and then re-pushed has no `promotedAt`.
 */
export function evaluatedRevisionUnpublished(
  change: Pick<Change, "githubHeadSha" | "evaluatedSha">,
): boolean {
  return (
    change.githubHeadSha !== undefined &&
    change.evaluatedSha !== undefined &&
    change.githubHeadSha !== change.evaluatedSha
  );
}

/**
 * Sync the change's evaluation verdict to GitHub as a commit status
 * (context "stratum/evaluation") on the evaluated commit. Prefers the PR head
 * sha GitHub reported (`githubHeadSha`, kept current by the PR webhook) since a
 * status can only be set on a sha that exists in the GitHub repo; falls back to
 * the evaluated workspace sha for changes whose branch was mirrored verbatim.
 *
 * Sets nothing when the evaluated revision is not on the pull request yet: the
 * PR head is a different revision, and a verdict on commits it does not carry
 * must not mark it passed or failed. Promoting the change again publishes the
 * revision and posts its verdict then.
 */
export async function syncChangeStatusToGitHub(
  opts: SyncChangeStatusOpts,
  logger: Logger,
): Promise<Result<{ sha?: string; skipped?: "unpublished" }, AppError>> {
  const { change, owner, repo, githubToken, evaluation, targetUrl } = opts;

  if (evaluatedRevisionUnpublished(change)) {
    logger.info("Evaluated revision is not on the pull request yet; no commit status set", {
      changeId: change.id,
      evaluatedSha: change.evaluatedSha,
      githubHeadSha: change.githubHeadSha,
    });
    return ok({ skipped: "unpublished" });
  }

  const sha = change.githubHeadSha ?? change.evaluatedSha;
  if (!sha) {
    return err(new AppError("Change has no evaluated commit sha", "INVALID_STATE", 400));
  }

  const client = new GitHubClient(githubToken, logger);
  const statusResult = await client.setStatus({
    owner,
    repo,
    sha,
    state: evaluation.passed ? "success" : "failure",
    description: `Stratum evaluation ${evaluation.passed ? "passed" : "failed"}: score ${(evaluation.score * 100).toFixed(1)}%${reviewStatusNote(evaluation.results ?? [])}`,
    context: EVALUATION_STATUS_CONTEXT,
    ...(targetUrl !== undefined ? { target_url: targetUrl } : {}),
  });

  if (!statusResult.success) {
    return err(
      new AppError(`Failed to set commit status: ${statusResult.error}`, "GITHUB_ERROR", 502),
    );
  }

  // One status per named review check (SI-61), on the same commit. Best
  // effort on its own: a check status that cannot be set must not hide the
  // evaluation status, which is the one the merge rules read.
  for (const check of (evaluation.results ?? []).flatMap(reviewChecksOf)) {
    const checkStatus = await client.setStatus({
      owner,
      repo,
      sha,
      state: check.passed ? "success" : "failure",
      description: checkStatusDescription(check),
      context: `${REVIEW_CHECK_STATUS_PREFIX}${check.name}`,
      ...(targetUrl !== undefined ? { target_url: targetUrl } : {}),
    });
    if (!checkStatus.success) {
      logger.warn("Failed to set a review check status on GitHub", {
        changeId: change.id,
        check: check.name,
        error: checkStatus.error,
      });
    }
  }

  logger.info("Set evaluation commit status on GitHub", {
    changeId: change.id,
    sha,
    passed: evaluation.passed,
  });
  return ok({ sha });
}

/**
 * Emit `review.findings_posted` (SI-393) for a review just posted to a change's
 * pull request, when it carried at least one finding. The count only: no
 * finding's text, file or line goes in the event. Never throws, like
 * `emitEvent` itself: a lost notification must not fail the report.
 */
export async function announceFindingsPosted(
  env: Pick<Env, "DB"> & Partial<Pick<Env, "EVENTS_QUEUE">>,
  logger: Logger,
  args: {
    change: Pick<Change, "id" | "project" | "projectId" | "title">;
    project: Pick<ProjectEntry, "id">;
    pullRequestNumber: number;
    count: number;
    reviewer: "stratum_review" | "agent_review";
  },
): Promise<void> {
  const { change, project, pullRequestNumber, count, reviewer } = args;
  // Nothing posted, or a count that is not a whole number: nothing to announce.
  if (!Number.isSafeInteger(count) || count <= 0) return;
  await emitEvent(
    env.DB,
    env.EVENTS_QUEUE,
    {
      type: "review.findings_posted",
      project: change.project,
      changeId: change.id,
      pullRequestNumber,
      count,
      reviewer,
      ...(change.title ? { title: change.title } : {}),
    },
    { type: "system" },
    logger,
    change.projectId ?? project.id,
  );
}

/**
 * Report an evaluation verdict to the change's linked GitHub PR: comment
 * (upserted) + commit status. No-op unless the project has a GitHub source AND
 * the change has a linked PR — pure-Stratum projects are untouched.
 *
 * Best-effort: every failure path logs and returns; nothing here may fail the
 * evaluation that produced the verdict.
 */
export async function reportEvaluationToGitHub(
  env: Pick<Env, "DB"> &
    GitHubAuthEnv &
    Partial<Pick<Env, "EVALUATION_QUEUE" | "AGENT_REVIEW_PROJECTS" | "EVENTS_QUEUE">>,
  change: Change,
  project: ProjectEntry,
  evaluation: EvaluationReport,
  logger: Logger,
): Promise<void> {
  if (!change.githubPrNumber) return;

  const projectRepo = resolveGitHubRepo(project);
  if (!projectRepo) return;

  // Prefer the PR's actual coordinates recorded on the change row (set by the
  // promotion route / PR webhook); fall back to the project's source repo.
  const owner = change.githubOwner ?? projectRepo.owner;
  const repo = change.githubRepo ?? projectRepo.repo;

  try {
    const tokenResult = await resolveGitHubToken(
      env,
      // A write (comment + status), so the project must be the canonical target.
      { owner, repo, principal: projectPrincipal(project), project },
      logger,
    );
    if (!tokenResult.success) {
      logger.warn("No GitHub credential — skipping evaluation report to GitHub", {
        changeId: change.id,
        error: tokenResult.error.message,
      });
      return;
    }
    const githubToken = tokenResult.data.token;

    const commentResult = await postEvaluationComment(
      env.DB,
      { change, owner, repo, githubToken, evaluation },
      logger,
    );
    if (!commentResult.success) {
      logger.warn("Failed to post evaluation comment to GitHub", {
        changeId: change.id,
        error: commentResult.error.message,
      });
    }

    // Findings inline on the pull request's lines (SI-35). Only for the
    // revision the pull request carries: findings about commits its head does
    // not have would land on the wrong code.
    const commitSha = change.githubHeadSha ?? change.evaluatedSha;
    if (commentResult.success && commitSha && !evaluatedRevisionUnpublished(change)) {
      const outcome = await postInlineReview(
        {
          client: new GitHubClient(githubToken, logger),
          owner,
          repo,
          pullNumber: change.githubPrNumber,
          commitSha,
          evaluation,
          summaryCommentId: commentResult.data.commentId,
        },
        logger,
      );
      await announceFindingsPosted(env, logger, {
        change,
        project,
        pullRequestNumber: change.githubPrNumber,
        count: findingsPosted(outcome),
        reviewer: "stratum_review",
      });
    }

    const statusResult = await syncChangeStatusToGitHub(
      { change, owner, repo, githubToken, evaluation },
      logger,
    );
    if (!statusResult.success) {
      logger.warn("Failed to set evaluation commit status on GitHub", {
        changeId: change.id,
        error: statusResult.error.message,
      });
    }

    // The agent reviewer (SI-105), for the revision the pull request carries.
    // Only queues a request, and only for a project the instance lists; the
    // consumer reads the base policy, which keeps it off unless enabled.
    if (commentResult.success && !evaluatedRevisionUnpublished(change)) {
      await requestAgentReview(env, change, project, logger);
    }
  } catch (error) {
    logger.warn("GitHub evaluation report threw; evaluation unaffected", {
      changeId: change.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * The named review checks a run answered, read back from its issue lines.
 * Only the `llm` evaluator answers checks, so only its lines are read: a line
 * in the same form from another evaluator is not a check result.
 */
function reviewChecksOf(result: EvaluatorRunReport): ReviewCheckResult[] {
  if (result.evaluatorType !== "llm") return [];
  return (result.issues ?? [])
    .map(parseCheckIssue)
    .filter((check): check is ReviewCheckResult => check !== null);
}

/** GitHub caps a status description at 140 characters. */
const STATUS_DESCRIPTION_CHARS = 140;

function checkStatusDescription(check: ReviewCheckResult): string {
  const lead = check.passed
    ? "Passed"
    : check.mode === "error"
      ? "Failed, blocks the change"
      : "Warning, does not block";
  const text = `${lead}: ${check.reason}`;
  return text.length > STATUS_DESCRIPTION_CHARS
    ? `${text.slice(0, STATUS_DESCRIPTION_CHARS - 1)}…`
    : text;
}

/** Escape markdown table cell content and keep it to one line. */
function tableCell(text: string, maxLength = 200): string {
  const oneLine = text.replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
  return oneLine.length > maxLength ? `${oneLine.slice(0, maxLength - 1)}…` : oneLine;
}

/**
 * The Status cell for an AI review row (SI-103): an advisory review says what
 * it would have decided, one with no verdict says it didn't finish, and one
 * still running as a reviewer job (SI-33) says so, rather than showing a pass
 * with a placeholder 0% score.
 */
const REVIEW_OUTCOME_STATUS: Record<ReviewOutcomeKind, string> = {
  passed: "✅",
  failed: "❌",
  would_pass: "✅ advisory · would pass",
  would_block: "⚠️ advisory · would block",
  incomplete: "⏸️ didn't finish",
  pending: "⏳ in progress",
};

/**
 * What the `stratum/evaluation` status adds after the score when an AI review
 * needs a word: it didn't finish, it is still running (SI-33), or (advisory)
 * it would have blocked. Empty otherwise, so the usual description is
 * unchanged.
 */
export function reviewStatusNote(results: EvaluatorRunReport[]): string {
  const outcomes = results.map(reviewOutcome).filter((o): o is ReviewOutcome => o !== null);
  if (outcomes.some((o) => o.kind === "incomplete")) return "; AI review didn't finish";
  if (outcomes.some((o) => o.kind === "pending")) return "; AI review in progress";
  if (outcomes.some((o) => o.kind === "would_block")) return "; AI review would block (advisory)";
  return "";
}

/**
 * One sentence naming the files a review that didn't finish left unreviewed
 * (SI-114): those of the parts with no verdict. Empty when none are recorded,
 * as for a review that stopped before it planned any parts, whose reason
 * already says it read nothing.
 */
export function unreviewedSentence(outcome: ReviewOutcome, shown = 3): string {
  if (outcome.kind !== "incomplete" || !outcome.unreviewed?.length) return "";
  const files = outcome.unreviewed;
  const named = files.slice(0, shown).join(", ");
  const rest = files.length - shown;
  return `Not reviewed: ${named}${rest > 0 ? ` and ${rest} more` : ""}.`;
}

/** Build the evaluation verdict comment body. */
export function buildEvaluationComment(evaluation: EvaluationReport): string {
  const status = evaluation.passed ? "✅" : "❌";
  const statusText = evaluation.passed ? "PASSED" : "FAILED";

  const lines = [
    `## ${status} Stratum Evaluation Results`,
    "",
    `**Composite Score:** ${(evaluation.score * 100).toFixed(1)}%`,
    `**Status:** ${statusText}`,
    ...(evaluation.policyAbsent
      ? ["", `${NO_POLICY_LINE} [Add a policy](${POLICY_DOCS_URL}).`]
      : []),
    "",
    "### Evaluator Results",
    "",
    "| Evaluator | Score | Status | Details |",
    "|-----------|-------|--------|---------|",
  ];

  // The comment is public wherever the repository is, and a GitHub reader isn't
  // necessarily a Stratum writer, so it carries the reader's view of each reason
  // (SI-141); the change page keeps the full one for writers.
  let reasonHidden = false;
  for (const full of evaluation.results) {
    const reason = evalReasonForViewer(full);
    if (reason !== full.reason) reasonHidden = true;
    const result = { ...full, reason };
    const outcome = reviewOutcome(result);
    const evaluatorStatus =
      outcome === null
        ? result.passed
          ? "✅"
          : "❌"
        : outcome.kind === "incomplete" && !outcome.advisory
          ? "❌ didn't finish"
          : REVIEW_OUTCOME_STATUS[outcome.kind];
    // Neither a review with no verdict nor one still running has a score yet.
    const score =
      outcome?.kind === "incomplete" || outcome?.kind === "pending"
        ? "—"
        : `${(result.score * 100).toFixed(1)}%`;
    const detail =
      outcome === null
        ? result.reason
        : [outcome.detail, unreviewedSentence(outcome)].filter(Boolean).join(" ");
    lines.push(
      `| ${tableCell(result.evaluatorType)} | ${score} | ${evaluatorStatus} | ${tableCell(detail)} |`,
    );
    // Each named review check (SI-61) is a row of its own under the review
    // that answered it, not a finding.
    for (const check of reviewChecksOf(result)) {
      const icon = check.passed ? "✅" : check.mode === "error" ? "❌" : "⚠️";
      lines.push(
        `| ${tableCell(`${result.evaluatorType} › ${check.name} (${check.mode})`)} | — | ${icon} | ${tableCell(check.reason)} |`,
      );
    }
  }

  if (reasonHidden) {
    lines.push(
      "",
      "_Why an evaluator couldn't run is shown to the project's writers on the change page._",
    );
  }

  const findings = evaluation.results.flatMap((result) =>
    (result.issues ?? [])
      .filter((issue) => parseCheckIssue(issue) === null)
      .map((issue) => `- **${tableCell(result.evaluatorType, 40)}**: ${findingText(issue)}`),
  );
  if (findings.length > 0) {
    lines.push("", "### Findings", "", ...findings.slice(0, FINDINGS_SHOWN));
    if (findings.length > FINDINGS_SHOWN) {
      const rest = findings.length - FINDINGS_SHOWN;
      lines.push(
        "",
        "<details>",
        `<summary>${rest} more ${rest === 1 ? "finding" : "findings"}</summary>`,
        "",
        ...findings.slice(FINDINGS_SHOWN, FINDINGS_IN_COMMENT),
        ...(findings.length > FINDINGS_IN_COMMENT
          ? ["", `_${findings.length - FINDINGS_IN_COMMENT} more on the change page._`]
          : []),
        "",
        "</details>",
      );
    }
  }

  lines.push("", "---", "", "_Evaluation performed by [Stratum](https://usestratum.dev)_");

  return lines.join("\n");
}

/** Findings listed in the open before the rest are folded away (SI-30). */
const FINDINGS_SHOWN = 10;
/**
 * Findings the comment carries at all. GitHub caps a comment at 65,536
 * characters, and a finding line is at most ~620 of them.
 */
const FINDINGS_IN_COMMENT = 60;

/**
 * One finding as a line of the comment. The text is the model's, and the
 * model reads the diff, so it is held to plain inline text: no HTML (which
 * could close the `<details>` or hide content), no Markdown (a link or image
 * the diff talked the model into), no `@` mentions (which would notify
 * people), no line breaks, and a bounded length.
 */
function findingText(issue: string): string {
  const flat = issue.replace(/\s+/g, " ").trim();
  const clipped = flat.length > 600 ? `${flat.slice(0, 599)}…` : flat;
  return clipped
    .replace(/[\\`*_[\]()!#|~]/g, "\\$&")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/@/g, "@\u200b");
}

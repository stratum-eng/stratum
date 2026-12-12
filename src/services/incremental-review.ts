/**
 * Review every push incrementally (SI-36).
 *
 * Re-evaluating a change used to review the whole change again: every push
 * paid for the full diff, and nothing recorded which commits a review had
 * actually read. Now each finished AI review records how far it read (the
 * `review` on its `eval_runs` row), and the next evaluation of the change
 * reviews only the commits after that, with the open findings of the last
 * review re-checked against them (`IncrementalReviewInput`).
 *
 * The whole change is reviewed instead whenever the delta cannot stand for it:
 * the first review, a rebase since the last review (`buildReviewDelta`), a
 * re-run on the same tip, a failing review that named no finding to re-check,
 * or a delta no smaller than the change itself. A catch-up merge of the
 * project's default branch no longer forces one (SI-145): the delta leaves out
 * what came in with the project's commits, and a merge that brought nothing of
 * the change's own carries the earlier findings forward unread.
 *
 * Only the `llm` evaluator reads the delta. The secret scan, diff policy and
 * sandbox still see the whole change, and the spend caps (SI-38) apply to an
 * incremental review exactly as to a full one: it is the same provider call,
 * only smaller.
 */
import { MAX_PRIOR_FINDINGS } from "../evaluation/llm-evaluator";
import type { EvalResult, IncrementalReviewInput } from "../evaluation/types";
import { listEvalRuns } from "../storage/eval-runs";
import type { EvalRun } from "../storage/eval-runs";
import { buildReviewDelta } from "../storage/review-delta";
import type { ArtifactsNamespace } from "../types";
import type { Logger } from "../utils/logger";

/** The last finished AI review of a change: how far it read, what it left open. */
export interface PriorReview {
  /** The commit it read the change up to. */
  toSha: string;
  passed: boolean;
  /** Its open findings, each re-checked by the next review. */
  findings: string[];
  /**
   * Those of `findings` that failed it. Only these can fail a follow-up: a
   * finding that did not block then does not become blocking later.
   */
  blocking: string[];
}

const SHORT_SHA = 7;
export const shortSha = (sha: string): string => sha.slice(0, SHORT_SHA);

/**
 * The newest `llm` row that records a finished review, as a {@link PriorReview}.
 * A row standing in for a review still running (SI-33) is not one, even if it
 * were to carry coverage: nothing on it has been read yet.
 */
export function latestReview(runs: readonly EvalRun[]): PriorReview | null {
  let latest: { key: string; run: EvalRun } | null = null;
  for (const run of runs) {
    if (run.evaluatorType !== "llm" || run.review?.toSha === undefined) continue;
    if (run.outcome?.kind === "pending") continue;
    const key = run.roundId ?? run.ranAt;
    if (latest === null || key.localeCompare(latest.key) > 0) latest = { key, run };
  }
  if (latest === null) return null;
  const { run } = latest;
  return {
    toSha: run.review?.toSha as string,
    passed: run.passed,
    findings: run.review?.findings ?? [],
    blocking: run.review?.blocking ?? [],
  };
}

/**
 * {@link latestReview} for a change, read from storage. A failed read is no
 * prior review: it costs a full review, never a skipped one.
 */
export async function loadPriorReview(
  db: D1Database,
  logger: Logger,
  changeId: string,
): Promise<PriorReview | undefined> {
  const runs = await listEvalRuns(db, logger, changeId);
  if (!runs.success) {
    logger.warn("Could not read the last AI review; reviewing the whole change", {
      changeId,
      error: runs.error.message,
    });
    return undefined;
  }
  return latestReview(runs.data) ?? undefined;
}

/** The files the earlier findings name, as `formatFinding` writes them. */
function findingPaths(findings: readonly string[]): string[] {
  return findings.flatMap((finding) => {
    const match = /^\[(?:blocker|major|minor|nit)\] (\S+?)(?::\d+(?:-\d+)?)? /.exec(finding);
    return match ? [match[1] as string] : [];
  });
}

/** An incremental review to run, and what its reason will say about it. */
export interface PlannedIncrementalReview {
  input: IncrementalReviewInput;
  commits: number;
  /** The project's default branch was merged in since the last review. */
  acrossMerge: boolean;
}

/**
 * The incremental review for a new tip, or null when the whole change must be
 * reviewed. Logs why, so a full review on a follow-up push is explained.
 */
export async function planIncrementalReview(args: {
  artifacts: ArtifactsNamespace | undefined;
  workspaceRemote: string;
  logger: Logger;
  prior: PriorReview;
  tipSha: string;
  forkPointSha: string;
  /** The whole change's diff, which the delta has to beat to be worth it. */
  fullDiff: string;
}): Promise<PlannedIncrementalReview | null> {
  const { prior, tipSha, logger } = args;
  const full = (why: string) => {
    logger.info("Reviewing the whole change", { reviewedSha: prior.toSha, tipSha, why });
    return null;
  };
  // A failing review that named no finding has nothing a delta can be checked
  // against: whatever failed it may be anywhere in the change.
  if (!prior.passed && prior.blocking.length === 0) {
    return full("the last review failed without a finding to re-check");
  }
  // More than one prompt lists could never all be shown resolved.
  if (prior.findings.length > MAX_PRIOR_FINDINGS) {
    return full("the last review left more findings open than a follow-up re-checks");
  }
  const delta = await buildReviewDelta(args.artifacts, args.workspaceRemote, logger, {
    reviewedSha: prior.toSha,
    tipSha,
    forkPointSha: args.forkPointSha,
    findingPaths: findingPaths(prior.findings),
  });
  if (delta.kind === "full") return full(delta.why);
  // New commits that net to no change (a commit and its revert) leave the
  // model nothing to read, and a failing review's findings nothing to be
  // checked against; the whole change is what is left to review. A catch-up
  // merge that brought nothing of the change's own is different: the change
  // read last time is the change now, so its findings carry forward unread.
  if (delta.diff.length === 0 && !delta.acrossMerge) {
    return full("the new commits change no file");
  }
  if (delta.diff.length >= args.fullDiff.length) {
    return full("the new commits are no smaller than the change");
  }
  logger.info("Reviewing the commits since the last review", {
    reviewedSha: prior.toSha,
    tipSha,
    commits: delta.commits,
    acrossMerge: delta.acrossMerge,
    deltaChars: delta.diff.length,
    fullChars: args.fullDiff.length,
    priorFindings: prior.findings.length,
  });
  return {
    input: {
      sinceSha: prior.toSha,
      diff: delta.diff,
      priorFindings: prior.findings,
      priorBlocking: prior.blocking,
    },
    commits: delta.commits,
    acrossMerge: delta.acrossMerge,
  };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Stamp each finished review with the commits it read, and say in its reason
 * how far the change has been reviewed, so the change page, the API and the
 * pull request summary all show what was not reviewed. Returns new results;
 * the ones given are not changed.
 *
 * `note` is what the change's own verdict should say too: how far a follow-up
 * read, or which commits a review that did not finish left unreviewed. Empty
 * for a full review, where the change's verdict already covers everything.
 */
export function stampReviews<T extends { evaluatorType: string; result: EvalResult }>(
  runs: T[],
  args: {
    tipSha: string;
    prior?: PriorReview | undefined;
    incremental?: PlannedIncrementalReview | null | undefined;
  },
): { runs: T[]; note: string } {
  const { tipSha, prior, incremental } = args;
  let changeNote = "";
  const stamped = runs.map((run) => {
    if (run.evaluatorType !== "llm") return run;
    const { result } = run;
    // A review still running as a reviewer job (SI-33) is stamped when it lands.
    if (result.pending === true) return run;
    if (result.review === undefined) {
      if (prior === undefined) return run;
      // The review did not finish, so the last one that did still marks how
      // far the change has been read.
      const note =
        prior.toSha === tipSha
          ? ""
          : ` Reviewed only up to ${shortSha(prior.toSha)}; the commits after it have not been reviewed.`;
      if (note === "") return run;
      changeNote = note.trim();
      return { ...run, result: { ...result, reason: `${result.reason}${note}` } };
    }
    const asIncremental = result.review.scope === "incremental" && incremental != null;
    const review = {
      ...result.review,
      // An evaluator that claimed an incremental review it was not offered
      // read only what it was given, which was the whole change.
      scope: asIncremental ? ("incremental" as const) : ("full" as const),
      toSha: tipSha,
      ...(asIncremental ? { fromSha: incremental.input.sinceSha } : {}),
    };
    const rechecked = incremental?.input.priorFindings.length ?? 0;
    const merged = asIncremental && incremental.acrossMerge;
    const note = asIncremental
      ? ` Reviewed up to ${shortSha(tipSha)}: the ${plural(incremental.commits, "commit", "commits")} since ${shortSha(incremental.input.sinceSha)}${
          merged ? ", leaving out the project's commits merged in" : ""
        }${
          rechecked > 0
            ? `, with ${plural(rechecked, "earlier finding", "earlier findings")} re-checked`
            : ""
        }.`
      : ` Reviewed in full up to ${shortSha(tipSha)}.`;
    if (asIncremental) changeNote = note.trim();
    return { ...run, result: { ...result, review, reason: `${result.reason}${note}` } };
  });
  return { runs: stamped, note: changeNote };
}

/**
 * Advisory AI review (SI-33): `advisory: true` on the `llm` entry keeps the
 * review's findings and cost but never lets its verdict fail the change. The
 * reason keeps what a blocking review would have decided, under one of these
 * prefixes, so anything that needs the real verdict (whether the review was
 * complete, what to show the person who pushed) can still read it.
 */
import { AI_LIMIT_REACHED_PREFIX } from "./ai-limit";
import type { EvalResult } from "./types";

export const ADVISORY_WOULD_FAIL = "Advisory, would have failed:";
export const ADVISORY_WOULD_PASS = "Advisory, would have passed:";

/** An AI review's result as an advisory one: passed, with what it decided kept in the reason. */
export function advisoryResult(result: EvalResult): EvalResult {
  return {
    ...result,
    passed: true,
    advisory: { verdictPassed: result.passed },
    reason: `${result.passed ? ADVISORY_WOULD_PASS : ADVISORY_WOULD_FAIL} ${result.reason}`,
  };
}

/** Whether a review passed on its own verdict, before advisory mode passed it anyway. */
export function reviewVerdictPassed(run: { passed: boolean; reason: string }): boolean {
  return run.passed && !run.reason.startsWith(ADVISORY_WOULD_FAIL);
}

/**
 * How the start of a reason reads when an AI review produced no verdict at all
 * (SI-103): it timed out, failed closed, hit a provider error, or was refused
 * by a usage meter before it ran. These are the leads `LLMEvaluator` and the
 * metering in `src/billing/enforcement.ts` write; a run that has one never
 * carries review coverage, because nothing was reviewed.
 */
export const INCOMPLETE_REVIEW_REASON_PREFIXES = [
  "LLM evaluator failed closed",
  "LLM evaluator error",
  "LLM error:",
  "AI review could not run:",
  "llm evaluator did not finish within",
  "llm evaluator failed:",
  AI_LIMIT_REACHED_PREFIX,
] as const;

/**
 * What an AI review run comes to for the person reading it (SI-103):
 * - `passed` / `failed`: a blocking review's own verdict.
 * - `would_pass` / `would_block`: an advisory review that finished, by the
 *   verdict it would have given; it never blocks the change either way.
 * - `incomplete`: the review produced no verdict. Its 0 score is a
 *   placeholder, so it is never shown as a score, and it never reads as
 *   passed, advisory or not.
 * - `pending`: the review is still running as a reviewer job (SI-33). Like
 *   `incomplete`, its score and pass are placeholders; unlike it, a verdict is
 *   still to come.
 */
export type ReviewOutcomeKind =
  | "passed"
  | "failed"
  | "would_pass"
  | "would_block"
  | "incomplete"
  | "pending";

export interface ReviewOutcome {
  kind: ReviewOutcomeKind;
  /** True when the policy ran the review as advisory, so it cannot block. */
  advisory: boolean;
  /** The reason in plain words, without the advisory prefix. */
  detail: string;
  /**
   * For a review that didn't finish, the files in the parts that got no
   * verdict, when that was recorded (SI-114). Empty when the review stopped
   * before it planned any parts; absent on runs from before it was recorded.
   */
  unreviewed?: string[];
}

/**
 * An AI review run's outcome as `eval_runs.outcome` keeps it (SI-114), decided
 * from what the evaluator and `advisoryResult` set on the result, so the page
 * and the pull request comment never have to read it back out of the reason.
 */
export interface StoredReviewOutcome {
  kind: ReviewOutcomeKind;
  advisory: boolean;
  unreviewed?: string[];
}

/** Most unreviewed file names one run stores, so a huge change cannot bloat the row. */
export const MAX_STORED_UNREVIEWED = 200;

/**
 * The outcome to store for a run, or null for any evaluator but `llm`. Reads
 * only structured fields: `pending` from the row standing in for a review
 * still running, `incomplete` from the evaluator (or `runEvaluation` for one
 * that errored), `advisory` from `advisoryResult`, and `passed`.
 */
export function outcomeToStore(
  evaluatorType: string,
  result: Pick<EvalResult, "passed" | "incomplete" | "advisory" | "pending">,
): StoredReviewOutcome | null {
  if (evaluatorType !== "llm") return null;
  const advisory = result.advisory !== undefined;
  if (result.pending === true) return { kind: "pending", advisory };
  if (result.incomplete !== undefined) {
    return {
      kind: "incomplete",
      advisory,
      unreviewed: result.incomplete.unreviewed.slice(0, MAX_STORED_UNREVIEWED),
    };
  }
  if (result.advisory !== undefined) {
    return { kind: result.advisory.verdictPassed ? "would_pass" : "would_block", advisory };
  }
  return { kind: result.passed ? "passed" : "failed", advisory };
}

/** The reason without the advisory prefix, and whether it had one. */
export function splitAdvisory(reason: string): { advisory: boolean; rest: string } {
  for (const prefix of [ADVISORY_WOULD_FAIL, ADVISORY_WOULD_PASS]) {
    if (reason.startsWith(prefix))
      return { advisory: true, rest: reason.slice(prefix.length).trim() };
  }
  return { advisory: false, rest: reason };
}

/** "120000" milliseconds as "2 minutes"; seconds when it is not whole minutes. */
function plainDuration(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) {
    const minutes = ms / 60_000;
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  const seconds = Math.round(ms / 1000);
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

const TIMEOUT_LEAD =
  /^LLM evaluator failed closed(?: on part (\d+) of (\d+))?: no verdict within (\d+)ms\.?/;
const STOPPED_LEAD = /^LLM evaluator (failed closed|error)(?: on part (\d+) of (\d+))?:\s*/;

/**
 * A review that produced no verdict, said in plain words: which part stopped,
 * why, and anything the reason adds after it (such as the last commit a
 * finished review read up to).
 */
export function plainIncompleteReason(reason: string): string {
  const timeout = TIMEOUT_LEAD.exec(reason);
  if (timeout) {
    const [lead, part, parts, ms] = timeout;
    const who = part !== undefined ? `Part ${part} of ${parts} of the AI review` : "The AI review";
    const rest = reason.slice(lead.length).trim();
    return `${who} didn't finish within ${plainDuration(Number(ms))}.${rest ? ` ${rest}` : ""}`;
  }
  const stopped = STOPPED_LEAD.exec(reason);
  if (stopped) {
    const [lead, how, part, parts] = stopped;
    const where = part !== undefined ? ` on part ${part} of ${parts}` : "";
    const what = how === "error" ? "hit an error" : "stopped without a verdict";
    return `The AI review ${what}${where}: ${reason.slice(lead.length)}`;
  }
  if (reason.startsWith("LLM error:")) {
    return `The AI review hit an error: ${reason.slice("LLM error:".length).trim()}`;
  }
  // `runEvaluation`'s own words for an evaluator past its deadline or one that threw.
  const deadline = /^llm evaluator did not finish within (\d+)ms\.?/.exec(reason);
  if (deadline) {
    const rest = reason.slice(deadline[0].length).trim();
    return `The AI review didn't finish within ${plainDuration(Number(deadline[1]))}.${rest ? ` ${rest}` : ""}`;
  }
  if (reason.startsWith("llm evaluator failed:")) {
    return `The AI review hit an error: ${reason.slice("llm evaluator failed:".length).trim()}`;
  }
  return reason;
}

/**
 * Read an `llm` run's outcome for display. Null for any other evaluator, whose
 * pass or fail is its own verdict.
 */
export function reviewOutcome(run: {
  evaluatorType: string;
  passed: boolean;
  reason: string;
  /** The stored outcome (SI-114); decides the kind when present. */
  outcome?: StoredReviewOutcome;
}): ReviewOutcome | null {
  if (run.evaluatorType !== "llm") return null;
  const { advisory, rest } = splitAdvisory(run.reason);
  if (run.outcome !== undefined) {
    const { kind, unreviewed } = run.outcome;
    return {
      kind,
      advisory: run.outcome.advisory,
      detail: kind === "incomplete" ? plainIncompleteReason(rest) : rest,
      ...(kind === "incomplete" && unreviewed !== undefined ? { unreviewed } : {}),
    };
  }
  // Rows from before the outcome was stored: read it from the reason.
  if (INCOMPLETE_REVIEW_REASON_PREFIXES.some((prefix) => rest.startsWith(prefix))) {
    return { kind: "incomplete", advisory, detail: plainIncompleteReason(rest) };
  }
  if (!advisory) return { kind: run.passed ? "passed" : "failed", advisory, detail: rest };
  return { kind: reviewVerdictPassed(run) ? "would_pass" : "would_block", advisory, detail: rest };
}

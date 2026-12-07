/**
 * Advisory AI review (SI-33): `advisory: true` on the `llm` entry keeps the
 * review's findings and cost but never lets its verdict fail the change. The
 * reason keeps what a blocking review would have decided, under one of these
 * prefixes, so anything that needs the real verdict (whether the review was
 * complete, what to show the person who pushed) can still read it.
 */
import type { EvalResult } from "./types";

export const ADVISORY_WOULD_FAIL = "Advisory, would have failed:";
export const ADVISORY_WOULD_PASS = "Advisory, would have passed:";

/** An AI review's result as an advisory one: passed, with what it decided kept in the reason. */
export function advisoryResult(result: EvalResult): EvalResult {
  return {
    ...result,
    passed: true,
    reason: `${result.passed ? ADVISORY_WOULD_PASS : ADVISORY_WOULD_FAIL} ${result.reason}`,
  };
}

/** Whether a review passed on its own verdict, before advisory mode passed it anyway. */
export function reviewVerdictPassed(run: { passed: boolean; reason: string }): boolean {
  return run.passed && !run.reason.startsWith(ADVISORY_WOULD_FAIL);
}

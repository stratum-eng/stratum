/**
 * The launch bars (SI-217), as a pass or fail line under a run's summary:
 * review recall placed on the bar set (CodeRabbit's and PR-Agent's Dec 5
 * findings on #495 to #502) of at least 83%, that is 10 of 12, and a median
 * cost per review under $0.06. The thresholds live in launch-bar.json so a
 * change to the bar is a one-line diff a reviewer sees.
 */
import thresholdsFile from "./launch-bar.json";

export type LaunchBarThresholds = {
  /** Least share of the bar set's expected findings placed, 0 to 1. */
  minBarRecallPlaced: number;
  /** A review's median cost must be under this, in dollars. */
  maxMedianDollarsPerReview: number;
};

export const LAUNCH_BAR: LaunchBarThresholds = thresholdsFile;

/** The cases the launch bar is set on: CodeRabbit's and PR-Agent's Dec 5 findings on #495 to #502. */
export const BAR_PRS: ReadonlySet<number> = new Set([495, 496, 497, 498, 499, 500, 501, 502]);

/** Pass or fail, or `unknown` when the run can't say (no price, no bar cases). */
export type BarOutcome = "pass" | "fail" | "unknown";

export type LaunchBarVerdict = {
  recall: { outcome: BarOutcome; value?: number; needed: number; found: number; expected: number };
  cost: { outcome: BarOutcome; value?: number; allowed: number };
  /** Both bars pass. `unknown` on either counts as not met. */
  met: boolean;
};

/**
 * The verdict for a run. `barFound` and `barExpected` are per round (the mean
 * when a run repeats); `medianDollars` is undefined when the model has no price.
 */
export function launchBarVerdict(
  run: { barFound: number; barExpected: number; medianDollars: number | undefined },
  thresholds: LaunchBarThresholds = LAUNCH_BAR,
): LaunchBarVerdict {
  const recallValue = run.barExpected > 0 ? run.barFound / run.barExpected : undefined;
  let recallOutcome: BarOutcome = "unknown";
  if (recallValue !== undefined) {
    recallOutcome = recallValue >= thresholds.minBarRecallPlaced ? "pass" : "fail";
  }
  const medianDollars =
    run.medianDollars !== undefined && Number.isFinite(run.medianDollars)
      ? run.medianDollars
      : undefined;
  let costOutcome: BarOutcome = "unknown";
  if (medianDollars !== undefined) {
    costOutcome = medianDollars < thresholds.maxMedianDollarsPerReview ? "pass" : "fail";
  }
  return {
    recall: {
      outcome: recallOutcome,
      ...(recallValue !== undefined ? { value: recallValue } : {}),
      needed: thresholds.minBarRecallPlaced,
      found: run.barFound,
      expected: run.barExpected,
    },
    cost: {
      outcome: costOutcome,
      ...(medianDollars !== undefined ? { value: medianDollars } : {}),
      allowed: thresholds.maxMedianDollarsPerReview,
    },
    met: recallOutcome === "pass" && costOutcome === "pass",
  };
}

/** The two lines printed under a run's summary. */
export function launchBarLines(verdict: LaunchBarVerdict): string[] {
  const { recall, cost } = verdict;
  const recallLine =
    recall.value === undefined
      ? `launch bar       recall: no bar cases (#495-#502) in this run, ${recall.needed.toFixed(2)} needed: UNKNOWN`
      : `launch bar       recall ${recall.value.toFixed(2)} of ${recall.needed.toFixed(2)} needed (${recall.found.toFixed(1)} of ${recall.expected} placed): ${recall.outcome.toUpperCase()}`;
  const costLine =
    cost.value === undefined
      ? `launch bar       median: no price for this model, $${cost.allowed.toFixed(3)} allowed: UNKNOWN`
      : `launch bar       median $${cost.value.toFixed(3)} of $${cost.allowed.toFixed(3)} allowed: ${cost.outcome.toUpperCase()}`;
  return [recallLine, costLine];
}

/** Bar-set totals per round from a run's case scores. */
export function barSetTotals(
  cases: readonly { name: string; source?: { pr?: number } }[],
  scores: readonly { name: string; expected: number; found: number; foundAnywhere: number }[],
  repeat: number,
): { barCases: Set<string>; barExpected: number; barFound: number; barAnywhere: number } {
  const barCases = new Set(cases.filter((c) => BAR_PRS.has(c.source?.pr ?? 0)).map((c) => c.name));
  const bar = scores.filter((s) => barCases.has(s.name));
  const rounds = Math.max(1, repeat);
  return {
    barCases,
    barExpected: bar.reduce((t, s) => t + s.expected, 0) / rounds,
    barFound: bar.reduce((t, s) => t + s.found, 0) / rounds,
    barAnywhere: bar.reduce((t, s) => t + s.foundAnywhere, 0) / rounds,
  };
}

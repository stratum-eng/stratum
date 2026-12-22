/**
 * The launch bar (SI-217), as a pass or fail line under a run's summary: a
 * median cost per review under $0.06. The threshold lives in launch-bar.json
 * so a change to the bar is a one-line diff a reviewer sees.
 *
 * Review recall placed on the bar set (CodeRabbit's and PR-Agent's Dec 5
 * findings on #495 to #502) is no longer a launch bar (product decision,
 * Dec 22, 2026, SI-413). It is still measured and printed, for information:
 * it passes or fails nothing.
 */
import thresholdsFile from "./launch-bar.json";

export type LaunchBarThresholds = {
  /** A review's median cost must be under this, in dollars. */
  maxMedianDollarsPerReview: number;
};

export const LAUNCH_BAR: LaunchBarThresholds = thresholdsFile;

/** The cases recall is measured on: CodeRabbit's and PR-Agent's Dec 5 findings on #495 to #502. */
export const BAR_PRS: ReadonlySet<number> = new Set([495, 496, 497, 498, 499, 500, 501, 502]);

/** Pass or fail, or `unknown` when the run can't say (no price). */
export type BarOutcome = "pass" | "fail" | "unknown";

export type LaunchBarVerdict = {
  /** Bar-set recall placed, for information only: it is not a launch bar. */
  recall: {
    value?: number;
    found: number;
    expected: number;
    /** Bar cases the run left out (`--case`): the figure is then on a subset. */
    missing: number;
  };
  cost: { outcome: BarOutcome; value?: number; allowed: number };
  /** The cost bar passes. `unknown` counts as not met. */
  met: boolean;
};

/**
 * The verdict for a run. `barFound` and `barExpected` are per round (the mean
 * when a run repeats); `barMissing` counts bar cases the run left out.
 * `medianDollars` is undefined when the model has no price. Only the cost bar
 * decides `met`; recall is carried for information.
 */
export function launchBarVerdict(
  run: {
    barFound: number;
    barExpected: number;
    barMissing: number;
    medianDollars: number | undefined;
  },
  thresholds: LaunchBarThresholds = LAUNCH_BAR,
): LaunchBarVerdict {
  const recallValue = run.barExpected > 0 ? run.barFound / run.barExpected : undefined;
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
      ...(recallValue !== undefined ? { value: recallValue } : {}),
      found: run.barFound,
      expected: run.barExpected,
      missing: run.barMissing,
    },
    cost: {
      outcome: costOutcome,
      ...(medianDollars !== undefined ? { value: medianDollars } : {}),
      allowed: thresholds.maxMedianDollarsPerReview,
    },
    met: costOutcome === "pass",
  };
}

/** Said beside a figure that is shown but judged against no bar: recall, and precision. */
export const INFO_LABEL = "for information, not a launch bar";

/** The two lines printed under a run's summary: recall for information, then the cost bar. */
export function launchBarLines(verdict: LaunchBarVerdict): string[] {
  const { recall, cost } = verdict;
  let recallLine: string;
  if (recall.value === undefined) {
    recallLine = `recall (info)    no bar cases (#495-#502) in this run, ${INFO_LABEL}`;
  } else {
    const left =
      recall.missing > 0 ? `; the run left out ${recall.missing} of the bar cases (#495-#502)` : "";
    recallLine = `recall (info)    ${recall.value.toFixed(2)} (${recall.found.toFixed(1)} of ${recall.expected} placed${left}), ${INFO_LABEL}`;
  }
  const costLine =
    cost.value === undefined
      ? `launch bar       median: no price for this model, $${cost.allowed.toFixed(3)} allowed: UNKNOWN`
      : `launch bar       median $${cost.value.toFixed(3)} of $${cost.allowed.toFixed(3)} allowed: ${cost.outcome.toUpperCase()}`;
  return [recallLine, costLine];
}

type NamedCase = { name: string; source?: { pr?: number } };

/**
 * Bar-set totals per round from a run's case scores, and how many of the
 * suite's bar cases (`allCases`) the run left out.
 */
export function barSetTotals(
  cases: readonly NamedCase[],
  scores: readonly { name: string; expected: number; found: number; foundAnywhere: number }[],
  repeat: number,
  allCases: readonly NamedCase[] = cases,
): {
  barCases: Set<string>;
  barExpected: number;
  barFound: number;
  barAnywhere: number;
  barMissing: number;
} {
  const isBar = (c: NamedCase) => BAR_PRS.has(c.source?.pr ?? 0);
  const barCases = new Set(cases.filter(isBar).map((c) => c.name));
  const barMissing = allCases.filter((c) => isBar(c) && !barCases.has(c.name)).length;
  const bar = scores.filter((s) => barCases.has(s.name));
  const rounds = Math.max(1, repeat);
  return {
    barCases,
    barExpected: bar.reduce((t, s) => t + s.expected, 0) / rounds,
    barFound: bar.reduce((t, s) => t + s.found, 0) / rounds,
    barAnywhere: bar.reduce((t, s) => t + s.foundAnywhere, 0) / rounds,
    barMissing,
  };
}

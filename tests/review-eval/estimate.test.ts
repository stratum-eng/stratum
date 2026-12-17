import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ReviewCase, buildJudgeMessages } from "../../src/evaluation/review-eval";
import type { EvalPolicy } from "../../src/evaluation/types";
import {
  CHARS_PER_TOKEN,
  type CaseInput,
  type EstimateInput,
  JUDGE_MAX_OUTPUT_TOKENS,
  RecordingProvider,
  agentBarEstimateLines,
  barEstimateLines,
  estimateCommand,
  estimateLines,
  estimateRun,
  judgeBaseChars,
  measureReviewInput,
  medianOf,
  priorFromHistory,
  priorFromResults,
  priorRuns,
  rangeText,
  resultsFiles,
} from "./estimate";

/** A fixed two-case run: one bar case with expected findings, one other case in two parts. */
const TWO_CASES: CaseInput[] = [
  { name: "bar-case", calls: 1, chars: 4_000, bar: true, judgeChars: 400 },
  { name: "other-case", calls: 2, chars: 10_002, bar: false, judgeChars: 0 },
];

const RUN: EstimateInput = {
  cases: TWO_CASES,
  repeat: 3,
  price: { input: 1, output: 10 },
  maxOutputTokens: 1_000,
  contextChars: 0,
  priorOutputTokens: 200,
  judgePrice: { input: 1, output: 10 },
};

const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,2 +1,3 @@",
  " const a = 1;",
  "+const b = 2;",
  " export { a };",
  "",
].join("\n");

function testCase(name: string, pr: number, extra: Partial<ReviewCase> = {}): ReviewCase {
  return {
    name,
    diff: DIFF,
    title: "Add b",
    description: "Adds a second constant.",
    shouldPass: true,
    source: { pr, sha: "0000000" },
    ...extra,
  };
}

const EXPECTED = [
  {
    file: "src/a.ts",
    lines: [2, 2] as [number, number],
    category: "correctness",
    severity: "minor" as const,
    summary: "b is never exported",
  },
];

const POLICY: EvalPolicy = {
  evaluators: [{ type: "llm", model: "openai/gpt-5.6-luna", maxOutputTokens: 1_000 }],
};

describe("review eval estimate (SI-319)", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    // Any network call fails the test: the estimate must make none.
    fetchSpy = vi.fn(() => {
      throw new Error("the estimate made a network call");
    });
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("matches a hand-computed figure for a fixed two-case run", () => {
    const estimate = estimateRun(RUN);
    // bar-case: 4,000 chars = 1,000 tokens in. Low adds the earlier median of
    // 200 output tokens: (1,000 x $1 + 200 x $10) / 1M = $0.003. High adds the
    // 1,000-token cap on its one call: (1,000 + 10,000) / 1M = $0.011.
    // other-case: 10,002 chars = 2,501 tokens (rounded up). Low: (2,501 +
    // 2,000) / 1M = $0.004501. High, two calls at the cap: (2,501 + 20,000) /
    // 1M = $0.022501.
    expect(estimate.perCase.map((c) => c.dollars)).toEqual([
      { low: expect.closeTo(0.003, 12), high: expect.closeTo(0.011, 12) },
      { low: expect.closeTo(0.004501, 12), high: expect.closeTo(0.022501, 12) },
    ]);
    expect(estimate.perCase[1]?.inputTokens).toEqual({ low: 2_501, high: 2_501 });
    expect(estimate.perCase[1]?.outputTokens).toEqual({ low: 200, high: 2_000 });
    expect(estimate.cases).toBe(2);
    expect(estimate.reviews).toBe(6);
    expect(estimate.calls).toBe(3);
    expect(estimate.chars).toEqual({ mean: 7_001, median: 7_001, min: 4_000, max: 10_002 });
    expect(estimate.perReview?.low).toBeCloseTo(0.0037505, 12);
    expect(estimate.perReview?.high).toBeCloseTo(0.0167505, 12);
    expect(estimate.medianPerReview?.low).toBeCloseTo(0.0037505, 12);
    // Three rounds of both cases.
    expect(estimate.total?.low).toBeCloseTo(0.022503, 12);
    expect(estimate.total?.high).toBeCloseTo(0.100503, 12);
    // The judge: only bar-case has expected findings. High: its 100-token
    // prompt plus the review's 1,000 output tokens as findings, and the
    // judge's 8,000-token cap: (1,100 + 80,000) / 1M = $0.0811, three times.
    expect(estimate.judgeCalls).toBe(3);
    expect(estimate.judgeTotal?.low).toBe(0);
    expect(estimate.judgeTotal?.high).toBeCloseTo(0.2433, 12);
    expect(JUDGE_MAX_OUTPUT_TOKENS).toBe(8_000);
    expect(CHARS_PER_TOKEN).toBe(4);

    const lines = estimateLines(estimate, RUN, {
      header: ["model            test"],
      judge: "judge-model",
    });
    expect(lines[0]).toBe("ESTIMATE ONLY: no model was called and nothing was sent.");
    expect(lines).toContain("model            test");
    expect(lines).toContain("price            $1 in, $10 out per million tokens");
    expect(lines).toContain("reviews          2 cases x 3 rounds = 6 reviews, 3 calls a round");
    expect(lines).toContain("input chars      7,001 per review (median 7,001, 4,000 to 10,002)");
    expect(lines).toContain("input tokens     1,751 per review (chars / 4)");
    expect(lines).toContain("output tokens    low 200 per review, high 1,000 per call (the cap)");
    expect(lines).toContain(
      "per review       low $0.00375, high $0.01675 (median low $0.00375, high $0.01675)",
    );
    expect(lines).toContain("whole run        low $0.0225, high $0.1005");
    expect(lines).toContain(
      "judge            judge-model: up to 3 calls, low $0.0000, high $0.2433 for the run, not in the figures above",
    );
    expect(lines.join("\n")).toContain(
      "Low: input plus 200 output tokens per review, the median of the earlier results file.",
    );
    expect(lines.join("\n")).toContain(
      "Reasoning tokens are billed as output and are not in the low figure.",
    );
  });

  it("prints no price instead of a number for a model with no price", () => {
    const run: EstimateInput = { ...RUN, price: undefined, judgePrice: undefined };
    const estimate = estimateRun(run);
    expect(estimate.perReview).toBeUndefined();
    expect(estimate.total).toBeUndefined();
    expect(estimate.judgeTotal).toBeUndefined();
    expect(estimate.perCase.every((c) => c.dollars === undefined)).toBe(true);
    const lines = estimateLines(estimate, run, { judge: "judge-model" });
    expect(lines).toContain("price            no price for this model");
    expect(lines).toContain("per review       no price (median no price)");
    expect(lines).toContain("whole run        no price");
    expect(lines).toContain(
      "judge            judge-model: up to 3 calls, no price for the run, not in the figures above",
    );
    expect(lines.join("\n")).not.toMatch(/per review {7}low \$/);
    expect(barEstimateLines(estimate, 0)).toEqual([
      "bar set          1 case (#495-#502)",
      "cost bar         no price for this model, $0.060 allowed: UNKNOWN",
    ]);
  });

  it("counts context and exploration in the high figure only", () => {
    const run: EstimateInput = {
      cases: [{ name: "c", calls: 2, chars: 8_000, bar: false, judgeChars: 0 }],
      repeat: 1,
      price: { input: 1, output: 1 },
      maxOutputTokens: 1_000,
      contextChars: 12_000,
      explore: { rounds: 3, chars: 30_000 },
    };
    const [c] = estimateRun(run).perCase;
    // Low: the 8,000 chars measured, no output.
    expect(c?.inputTokens.low).toBe(2_000);
    expect(c?.outputTokens.low).toBe(0);
    // High: (8,000 + 2 x 12,000) / 4 = 8,000 tokens a call set, resent on 4
    // calls per part, plus 7,500 tokens read in each of 3 rounds per part.
    expect(c?.inputTokens.high).toBe(8_000 * 4 + 2 * 7_500 * 3);
    expect(c?.outputTokens.high).toBe(2 * 4 * 1_000);
    const lines = estimateLines(estimateRun(run), run);
    expect(lines).toContain(
      "input tokens     2,000 per review (chars / 4), up to 77,000 with context and exploration",
    );
    expect(lines).toContain("reviews          1 case x 1 round = 1 review, 2 calls a round");
    expect(lines.join("\n")).toContain(
      "High: input with 12,000 chars of context a call resent on each of 4 explore calls plus the output cap on every call.",
    );
    expect(lines.join("\n")).toContain(
      "Low: input plus no output (no earlier results file for this model).",
    );
    const contextOnly = { ...run, explore: undefined };
    expect(estimateLines(estimateRun(contextOnly), contextOnly)).toContain(
      "input tokens     2,000 per review (chars / 4), up to 8,000 with context",
    );
  });

  it("reads an empty run as zeros, not as a failure", () => {
    const run: EstimateInput = { ...RUN, cases: [], repeat: 0 };
    const estimate = estimateRun(run);
    expect(estimate.repeat).toBe(1);
    expect(estimate.reviews).toBe(0);
    expect(estimate.chars).toEqual({ mean: 0, median: 0, min: 0, max: 0 });
    expect(estimate.perReview).toBeUndefined();
    expect(barEstimateLines(estimate, 2)).toEqual([
      "bar set          0 cases (#495-#502), 2 left out by --case",
      "cost bar         no bar cases in this run: UNKNOWN",
    ]);
  });

  it("reads the cost bar from the bar set's median", () => {
    const cases = (chars: number): CaseInput[] => [
      { name: "a", calls: 1, chars, bar: true, judgeChars: 0 },
      { name: "b", calls: 1, chars, bar: true, judgeChars: 0 },
      { name: "c", calls: 1, chars: 4_000_000, bar: false, judgeChars: 0 },
    ];
    const run = (chars: number, cap: number): EstimateInput => ({
      cases: cases(chars),
      repeat: 1,
      price: { input: 1, output: 1 },
      maxOutputTokens: cap,
      contextChars: 0,
    });
    // 4,000 chars = 1,000 tokens = $0.001 low; high adds the cap at $1/M.
    expect(barEstimateLines(estimateRun(run(4_000, 1_000)), 0, 0.06)[1]).toBe(
      "cost bar         run median low $0.0010, high $0.0020 per review, under $0.060 needed: PASS at both ends",
    );
    expect(barEstimateLines(estimateRun(run(4_000, 100_000)), 0, 0.06)[1]).toBe(
      "cost bar         run median low $0.0010, high $0.1010 per review, under $0.060 needed: depends on the output",
    );
    expect(barEstimateLines(estimateRun(run(400_000, 1_000)), 0, 0.06)[1]).toBe(
      "cost bar         run median low $0.1000, high $0.1010 per review, under $0.060 needed: FAIL at both ends",
    );
    expect(barEstimateLines(estimateRun(run(4_000, 1_000)), 0)[0]).toBe(
      "bar set          2 cases (#495-#502)",
    );
  });

  it("says UNKNOWN when --case left bar cases out, even under the bar", () => {
    const cases: CaseInput[] = [
      { name: "a", calls: 1, chars: 4_000, bar: true, judgeChars: 0 },
      { name: "b", calls: 1, chars: 4_000, bar: true, judgeChars: 0 },
    ];
    const run: EstimateInput = {
      cases,
      repeat: 1,
      price: { input: 1, output: 1 },
      maxOutputTokens: 1_000,
      contextChars: 0,
    };
    expect(barEstimateLines(estimateRun(run), 6, 0.06)).toEqual([
      "bar set          2 cases (#495-#502), 6 left out by --case",
      "cost bar         run median low $0.0010, high $0.0020 per review, under $0.060 needed: UNKNOWN, the whole bar set is needed",
    ]);
  });

  it("takes the cost bar from every case's median, as a recorded run does", () => {
    const cheap = (name: string): CaseInput => ({
      name,
      calls: 1,
      chars: 4_000,
      bar: true,
      judgeChars: 0,
    });
    const dear = (name: string): CaseInput => ({
      name,
      calls: 1,
      chars: 400_000,
      bar: false,
      judgeChars: 0,
    });
    const run: EstimateInput = {
      cases: [cheap("a"), cheap("b"), dear("c"), dear("d"), dear("e")],
      repeat: 1,
      price: { input: 1, output: 1 },
      maxOutputTokens: 1_000,
      contextChars: 0,
    };
    // The bar cases alone would pass at $0.001; the run's median is a dear case.
    expect(barEstimateLines(estimateRun(run), 0, 0.06)[1]).toBe(
      "cost bar         run median low $0.1000, high $0.1010 per review, under $0.060 needed: FAIL at both ends",
    );
  });

  it("keeps an earlier run's output within this run's output cap", () => {
    const run: EstimateInput = {
      cases: [{ name: "a", calls: 1, chars: 4_000, bar: true, judgeChars: 0 }],
      repeat: 1,
      price: { input: 1, output: 10 },
      maxOutputTokens: 1_000,
      contextChars: 0,
      priorOutputTokens: 8_000,
    };
    const [only] = estimateRun(run).perCase;
    expect(only?.outputTokens).toEqual({ low: 1_000, high: 1_000 });
    expect(only?.dollars?.low).toBeLessThanOrEqual(only?.dollars?.high ?? 0);
  });

  it("gives no bar verdict for an agentic reviewer", () => {
    expect(agentBarEstimateLines()).toEqual([
      "cost bar         UNKNOWN: an agent's cost per review is only known from a recorded run",
    ]);
  });

  it("measures the prompts through the gate's evaluator and makes no fetch", async () => {
    const big = testCase("big", 600, {
      diff: Array.from(
        { length: 3 },
        (_, i) =>
          `diff --git a/src/f${i}.ts b/src/f${i}.ts\n--- a/src/f${i}.ts\n+++ b/src/f${i}.ts\n@@ -0,0 +1,400 @@\n${Array.from({ length: 400 }, (_, n) => `+export const v${n} = ${n};`).join("\n")}\n`,
      ).join(""),
    });
    const cases = [testCase("small", 497, { expected: EXPECTED }), big];
    const policy: EvalPolicy = {
      evaluators: [
        { type: "llm", model: "openai/gpt-5.6-luna", maxOutputTokens: 1_000, maxDiffChars: 12_000 },
      ],
    };
    const measured = await measureReviewInput(cases, policy, { judge: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    const [small, large] = measured;
    expect(small?.name).toBe("small");
    expect(small?.bar).toBe(true);
    expect(small?.calls).toBe(1);
    // The prompt holds the system prompt, the policy, the change's text and
    // the numbered diff, so it is well over the diff alone.
    expect(small?.chars).toBeGreaterThan(DIFF.length + "Add b".length + 1_000);
    expect(small?.judgeChars).toBe(
      buildJudgeMessages(EXPECTED, []).reduce((t, m) => t + m.content.length, 0),
    );
    // A diff over the window is reviewed in parts, one call each.
    expect(large?.bar).toBe(false);
    expect(large?.calls).toBeGreaterThan(1);
    expect(large?.judgeChars).toBe(0);
    // With `--judge location` no judge prompt is counted.
    const { source: _source, ...unsourced } = cases[0] as ReviewCase;
    const located = await measureReviewInput([unsourced], policy, { judge: false });
    expect(located[0]?.judgeChars).toBe(0);
    expect(located[0]?.bar).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("counts no call for a policy the gate fails closed on before calling", async () => {
    const huge: EvalPolicy = {
      evaluators: [
        { type: "llm", model: "m" },
        // Over the gate's policy context limit: it fails closed, sending nothing.
        { type: "diff", forbiddenPatterns: ["x".repeat(10_000)] },
      ],
    };
    const measured = await measureReviewInput([testCase("small", 1)], huge, { judge: false });
    expect(measured[0]?.calls).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("records calls and answers with an empty verdict", async () => {
    const provider = new RecordingProvider();
    const answer = await provider.run("m", [{ role: "user", content: "abcd" }]);
    expect(answer.success).toBe(true);
    expect(answer.success && JSON.parse(answer.data.text)).toEqual({
      score: 1,
      summary: "estimate",
      findings: [],
    });
    await provider.run("m", [{ role: "system", content: "ab" }], { maxOutputTokens: 5 });
    expect(provider.calls).toEqual([
      { model: "m", chars: 4 },
      { model: "m", chars: 2, options: { maxOutputTokens: 5 } },
    ]);
    expect(judgeBaseChars([])).toBe(0);
  });

  it("names an earlier run with no price, and one judge call, plainly", () => {
    const run: EstimateInput = { ...RUN, repeat: 1, cases: [TWO_CASES[0] as CaseInput] };
    const lines = estimateLines(estimateRun(run), run, {
      judge: "j",
      prior: [{ source: "history (2026-12-01)" }],
    });
    expect(lines).toContain(
      "judge            j: up to 1 call, low $0.0000, high $0.0811 for the run, not in the figures above",
    );
    expect(lines).toContain(
      "measured before  no price per review (median no price), history (2026-12-01)",
    );
  });

  it("takes medians and ranges as a reader expects", () => {
    expect(medianOf([])).toBe(0);
    expect(medianOf([3, 1, 2])).toBe(2);
    expect(medianOf([4, 1, 3, 2])).toBe(2.5);
    expect(rangeText(undefined)).toBe("no price");
    expect(rangeText({ low: 0.1, high: 0.25 }, 2)).toBe("low $0.10, high $0.25");
  });
});

describe("earlier measurements beside the estimate (SI-319)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "estimate-"));
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        throw new Error("the estimate made a network call");
      }),
    );
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  const write = (name: string, body: unknown) => {
    const path = join(dir, name);
    writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
    return path;
  };

  it("uses the newest results file for the same model and effort", () => {
    const files = [
      write("a.json", {
        ranAt: "2026-12-01T00:00:00Z",
        model: "m",
        reasoningEffort: null,
        summary: { dollarsPerReview: 0.01, dollarsPerReviewMedian: 0.009 },
        cases: [{ outputTokens: 100 }],
      }),
      write("b.json", {
        ranAt: "2026-12-10T00:00:00Z",
        model: "m",
        reasoningEffort: null,
        summary: { dollarsPerReview: 0.02, dollarsPerReviewMedian: 0.018 },
        cases: [{ outputTokens: 300 }, { outputTokens: 100 }, { outputTokens: 200 }, {}],
      }),
      // Newer, but another effort or model: not the same reviewer.
      write("c.json", { ranAt: "2026-12-12T00:00:00Z", model: "m", reasoningEffort: "high" }),
      write("d.json", { ranAt: "2026-12-12T00:00:00Z", model: "other" }),
      write("broken.json", "{ not json"),
      join(dir, "missing.json"),
    ];
    expect(priorFromResults(files, "m", undefined)).toEqual({
      source: `${join(dir, "b.json")} (2026-12-10)`,
      meanDollars: 0.02,
      medianDollars: 0.018,
      medianOutputTokens: 200,
    });
    expect(priorFromResults(files, "m", "high")).toEqual({
      source: `${join(dir, "c.json")} (2026-12-12)`,
    });
    expect(priorFromResults(files, "nobody", undefined)).toBeUndefined();
    // A file with no date still counts when it is the only one.
    const undated = write("e.json", { model: "z" });
    expect(priorFromResults([undated], "z", undefined)?.source).toBe(undated);
  });

  it("reads the history's last row for the same reviewer", () => {
    const history = [
      "# Launch-bar runs",
      "| Date | Commit | Reviewer | Budget | Repeats | Bar recall placed | Median $/review | Mean $/review | Recall bar | Cost bar |",
      "|---|---|---|---|---|---|---|---|---|---|",
      "| 2026-12-10 | abc | workers-ai m | job | 3 | 0.5 | $0.0100 | $0.0120 | fail | pass |",
      "| 2026-12-11 | def | workers-ai m (reasoning high) | job | 3 | 0.5 | $0.0500 | $0.0600 | fail | pass |",
      "| 2026-12-12 | 123 | workers-ai m | job | 3 | 0.6 | $0.0110 | $0.0130 | fail | pass |",
      "| 2026-12-13 | 456 | workers-ai x | job | 3 | 0.6 | no price | no price | fail | unknown |",
      "| short | row |",
      "| 2026-12-14 | 789 | workers-ai y | job | 3 | 0.6 | $0.0200 | $0.0300 | fail | pass",
    ].join("\n");
    expect(priorFromHistory(history, "workers-ai m")).toEqual({
      source: "launch-bar history (2026-12-12)",
      meanDollars: 0.013,
      medianDollars: 0.011,
    });
    expect(priorFromHistory(history, "workers-ai x")).toEqual({
      source: "launch-bar history (2026-12-13)",
    });
    expect(priorFromHistory(history, "workers-ai nobody")).toBeUndefined();
    // A row someone pasted without its closing bar still reads.
    expect(priorFromHistory(history, "workers-ai y")).toEqual({
      source: "launch-bar history (2026-12-14)",
      meanDollars: 0.03,
      medianDollars: 0.02,
    });
  });

  it("lists results files and survives a missing directory or history", () => {
    write("z.json", {});
    write("a.json", {});
    write("notes.txt", "x");
    expect(resultsFiles(dir)).toEqual([join(dir, "a.json"), join(dir, "z.json")]);
    expect(resultsFiles(join(dir, "nope"))).toEqual([]);
    expect(
      priorRuns({
        model: "m",
        reasoningEffort: undefined,
        reviewer: "workers-ai m",
        resultsFiles: [],
        historyPath: join(dir, "no-history.md"),
      }),
    ).toEqual([]);
  });

  it("--estimate end to end: earlier output in the low figure, the bar set, no fetch", async () => {
    const results = write("run.json", {
      ranAt: "2026-12-10T00:00:00Z",
      model: "openai/gpt-5.6-luna",
      reasoningEffort: null,
      summary: { dollarsPerReview: 0.004, dollarsPerReviewMedian: 0.003 },
      cases: [{ outputTokens: 500 }],
    });
    const history = write(
      "history.md",
      "| 2026-12-11 | abc | workers-ai openai/gpt-5.6-luna | job | 3 | 0.5 | $0.0030 | $0.0040 | fail | pass |\n",
    );
    const bar = testCase("bar", 497, { expected: EXPECTED });
    const leftOut = testCase("left-out", 498);
    const lines = await estimateCommand({
      cases: [bar, testCase("other", 600)],
      allCases: [bar, leftOut, testCase("other", 600)],
      policy: POLICY,
      repeat: 3,
      price: { input: 0.2, output: 1.2 },
      maxOutputTokens: 1_000,
      contextChars: 0,
      judgeModel: "openai/gpt-5.6-luna",
      judgePrice: { input: 0.2, output: 1.2 },
      model: "openai/gpt-5.6-luna",
      reasoningEffort: undefined,
      reviewer: "workers-ai openai/gpt-5.6-luna",
      resultsFiles: [results],
      historyPath: history,
      launchBar: true,
      header: ["model            workers-ai openai/gpt-5.6-luna"],
    });
    expect(fetch).not.toHaveBeenCalled();
    const text = lines.join("\n");
    expect(text).toContain("reviews          2 cases x 3 rounds = 6 reviews, 2 calls a round");
    expect(text).toContain("output tokens    low 500 per review");
    expect(text).toContain(
      `measured before  $0.00400 per review (median $0.00300), ${results} (2026-12-10)`,
    );
    expect(text).toContain(
      "measured before  $0.00400 per review (median $0.00300), launch-bar history (2026-12-11)",
    );
    expect(text).toContain("judge            openai/gpt-5.6-luna: up to 3 calls");
    expect(text).toContain("bar set          1 case (#495-#502), 1 left out by --case");
    expect(text).toMatch(
      /cost bar {9}run median low \$0\.\d{4}, high \$0\.\d{4} per review, under \$0\.060 needed: UNKNOWN, the whole bar set is needed/,
    );

    // `--judge location`, no earlier runs, no launch bar.
    const plain = await estimateCommand({
      cases: [bar],
      allCases: [bar],
      policy: POLICY,
      repeat: 1,
      price: undefined,
      maxOutputTokens: 1_000,
      contextChars: 12_000,
      explore: { rounds: 3, chars: 30_000 },
      judgeModel: undefined,
      judgePrice: undefined,
      model: "unpriced",
      reasoningEffort: undefined,
      reviewer: "workers-ai unpriced",
      resultsFiles: [],
      historyPath: join(dir, "none.md"),
      launchBar: false,
      header: [],
    });
    expect(plain.join("\n")).not.toContain("judge ");
    expect(plain.join("\n")).not.toContain("bar set");
    expect(plain).toContain("whole run        no price");
    expect(fetch).not.toHaveBeenCalled();
  });
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildJudgeMessages,
  type Judge,
  judgeKnown,
  modelPrice,
  type ReviewCase,
  scoreCase,
} from "../../src/evaluation/review-eval";
import type { EvalPolicy } from "../../src/evaluation/types";
import { err, ok } from "../../src/utils/result";
import {
  AGENTIC_JUDGE_NEEDED,
  agentBarEstimateLines,
  agenticJudgeProblem,
  barEstimateLines,
  type CaseInput,
  CHARS_PER_TOKEN,
  type EstimateInput,
  estimateCommand,
  estimateLines,
  estimateRun,
  isAgenticModel,
  JUDGE_MAX_OUTPUT_TOKENS,
  judgeBaseChars,
  measureReviewInput,
  medianOf,
  priorFromHistory,
  priorFromResults,
  priorRuns,
  RecordingProvider,
  rangeText,
  resultsFiles,
  storedResults,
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

  it("sizes the judge's prompt from known false alarms too, as scoring asks it (SI-325)", async () => {
    const alarm = { file: "src/a.ts", lines: [1, 1] as [number, number], summary: "a is unused" };
    const alarmsOnly = testCase("alarms-only", 600, { falseAlarms: [alarm] });
    const mixed = testCase("mixed", 600, { expected: EXPECTED, falseAlarms: [alarm] });
    const expectedOnly = testCase("expected-only", 600, { expected: EXPECTED });
    const chars = (known: ReturnType<typeof judgeKnown>) =>
      buildJudgeMessages(known, []).reduce((t, m) => t + m.content.length, 0);
    const [a, m, e] = await measureReviewInput([alarmsOnly, mixed, expectedOnly], POLICY, {
      judge: true,
    });
    // A case with only false alarms still asks the judge.
    expect(a?.judgeChars).toBeGreaterThan(0);
    expect(a?.judgeChars).toBe(chars(judgeKnown(alarmsOnly)));
    // A mixed case counts both lists, more than its expected findings alone.
    expect(m?.judgeChars).toBe(chars([...EXPECTED, ...judgeKnown({ falseAlarms: [alarm] })]));
    expect(m?.judgeChars ?? 0).toBeGreaterThan(e?.judgeChars ?? 0);
    // No list, or `--judge location`: no judge call.
    const [none] = await measureReviewInput([testCase("none", 600)], POLICY, { judge: true });
    expect(none?.judgeChars).toBe(0);
    const [located] = await measureReviewInput([mixed], POLICY, { judge: false });
    expect(located?.judgeChars).toBe(0);
    const run = estimateRun({ ...RUN, repeat: 1, cases: [a as CaseInput] });
    expect(run.judgeCalls).toBe(1);

    // Scoring asks the judge with the same list the estimate sized.
    const judge = vi.fn<Judge>(async () => []);
    const verdict = {
      passed: false,
      score: 0.5,
      reason: "r",
      findings: [{ severity: "minor", message: "something", file: "src/a.ts", line: 2 }],
    };
    await scoreCase(mixed, ok(verdict) as never, judge, {
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 0,
    });
    expect(judge).toHaveBeenCalledTimes(1);
    expect(judge.mock.calls[0]?.[0]).toEqual(judgeKnown(mixed));
    expect(judgeBaseChars(judgeKnown(mixed))).toBe(m?.judgeChars);
    await scoreCase(mixed, err({ message: "boom" }) as never, judge, {
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 0,
    });
    expect(judge).toHaveBeenCalledTimes(1);
  });

  it("says the low figure holds an earlier reasoning run's output, numbers unchanged (SI-325)", () => {
    const plain = estimateLines(estimateRun(RUN), RUN);
    const reasoned = estimateLines(estimateRun(RUN), RUN, { priorReasoningEffort: "high" });
    expect(reasoned.join("\n")).toContain(
      "Reasoning tokens are billed as output; the low figure includes the earlier run's (reasoning high) as its provider counted them.",
    );
    expect(reasoned.join("\n")).not.toContain("are not in the low figure");
    // Only the method's second line differs.
    expect(reasoned.slice(0, -1)).toEqual(plain.slice(0, -1));
    // With no earlier output in the low figure, today's wording stands.
    const bare: EstimateInput = { ...RUN, priorOutputTokens: undefined };
    const none = estimateLines(estimateRun(bare), bare, { priorReasoningEffort: "high" });
    expect(none.at(-1)).toBe(
      "                 Reasoning tokens are billed as output and are not in the low figure.",
    );
  });

  it("finds no price for an inherited property name, so nothing prints $NaN (SI-325)", () => {
    expect(modelPrice("constructor")).toBeUndefined();
    expect(modelPrice("toString")).toBeUndefined();
    expect(modelPrice("__proto__")).toBeUndefined();
    expect(modelPrice(undefined)).toBeUndefined();
    expect(modelPrice("openai/gpt-5.6-sol")).toEqual({ input: 5, output: 30 });
    expect(modelPrice("openai/gpt-6-luna")).toEqual({ input: 0.1, output: 0.5 });
    const run: EstimateInput = {
      ...RUN,
      price: modelPrice("constructor"),
      judgePrice: modelPrice("hasOwnProperty"),
    };
    const lines = estimateLines(estimateRun(run), run, { judge: "hasOwnProperty" });
    expect(lines.join("\n")).not.toContain("NaN");
    expect(lines).toContain("price            no price for this model");
    expect(lines).toContain("whole run        no price");
  });

  it("refuses an agentic estimate without a judge choice, as the run does (SI-325)", () => {
    for (const model of ["codex:gpt-5.6", "replay:findings.json", "ocr:gpt-5.6"]) {
      expect(isAgenticModel(model)).toBe(true);
      expect(agenticJudgeProblem({ model })).toBe(AGENTIC_JUDGE_NEEDED);
      expect(agenticJudgeProblem({ model, judgeModel: "" })).toBe(AGENTIC_JUDGE_NEEDED);
      // `--judge location` is the explicit no-model choice.
      expect(agenticJudgeProblem({ model, judgeModel: "location" })).toBeUndefined();
      expect(agenticJudgeProblem({ model, judgeModel: "@cf/judge" })).toBeUndefined();
    }
    expect(AGENTIC_JUDGE_NEEDED).toBe(
      "an agentic reviewer needs --judge-model or --judge location",
    );
    // A model call judges with its own model when none is named.
    expect(isAgenticModel("openai/gpt-5.6-luna")).toBe(false);
    expect(isAgenticModel(undefined)).toBe(false);
    expect(agenticJudgeProblem({ model: "openai/gpt-5.6-luna" })).toBeUndefined();
    expect(agenticJudgeProblem({})).toBeUndefined();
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
      reasoningEffort: "high",
    });
    expect(priorFromResults(files, "nobody", undefined)).toBeUndefined();
    // A file with no date still counts when it is the only one.
    const undated = write("e.json", { model: "z" });
    expect(priorFromResults([undated], "z", undefined)?.source).toBe(undated);
  });

  it("keeps runs under a policy file apart from runs under the bare defaults (+policy)", () => {
    const files = [
      write("bare.json", {
        ranAt: "2026-12-22T00:00:00Z",
        model: "m",
        reasoningEffort: "high",
        policy: null,
        cases: [{ outputTokens: 100 }],
      }),
      write("policy.json", {
        ranAt: "2026-12-21T00:00:00Z",
        model: "m",
        reasoningEffort: "high",
        policy: ".stratum/policy.yaml",
        cases: [{ outputTokens: 900 }],
      }),
      write("bad-policy.json", { model: "m", reasoningEffort: "high", policy: 4 }),
    ];
    expect(priorFromResults(files, "m", "high")?.medianOutputTokens).toBe(100);
    expect(priorFromResults(files, "m", "high", ".stratum/policy.yaml")?.medianOutputTokens).toBe(
      900,
    );
    expect(priorFromResults(files, "m", "high", "other.yaml")).toBeUndefined();
  });

  it("skips a results file that parses but can't be used, and keeps older valid ones (SI-325)", () => {
    const files = [
      write("null.json", "null"),
      write("number.json", "42"),
      write("string.json", '"text"'),
      write("array.json", [{ model: "m" }]),
      write("no-model.json", { ranAt: "2026-12-20T00:00:00Z" }),
      write("model-number.json", { model: 5 }),
      write("bad-ran-at.json", { model: "m", ranAt: 7 }),
      write("bad-effort.json", { model: "m", reasoningEffort: 3, ranAt: "2026-12-20T00:00:00Z" }),
      write("bad-summary.json", { model: "m", summary: "x", ranAt: "2026-12-20T00:00:00Z" }),
      write("bad-cases.json", { model: "m", cases: { outputTokens: 1 }, ranAt: "2026-12-20" }),
      // Older and valid: no summary, and case entries that give no figure.
      write("older.json", {
        ranAt: "2026-12-01T00:00:00Z",
        model: "m",
        cases: [null, 3, "x", { outputTokens: "9" }, { outputTokens: 40 }, { outputTokens: 60 }],
      }),
    ];
    expect(() => priorFromResults(files, "m", undefined)).not.toThrow();
    expect(priorFromResults(files, "m", undefined)).toEqual({
      source: `${join(dir, "older.json")} (2026-12-01)`,
      medianOutputTokens: 50,
    });
    expect(storedResults(null)).toBeUndefined();
    expect(storedResults({ model: "m" })).toEqual({ model: "m", summary: {}, outputTokens: [] });
    expect(storedResults({ model: "m", reasoningEffort: null })).toEqual({
      model: "m",
      summary: {},
      outputTokens: [],
    });
    // A reasoning run's effort travels with its output, for the method line.
    const reasoned = write("reasoned.json", {
      model: "m",
      reasoningEffort: "high",
      cases: [{ outputTokens: 900 }],
    });
    expect(priorFromResults([reasoned], "m", "high")).toEqual({
      source: reasoned,
      medianOutputTokens: 900,
      reasoningEffort: "high",
    });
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
      // Since Dec 22, 2026 the recall column is information only (SI-413).
      "| 2026-12-23 | abd | workers-ai z | job | 3 | 0.1 | $0.0040 | $0.0050 | info | pass |",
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
    expect(priorFromHistory(history, "workers-ai z")).toEqual({
      source: "launch-bar history (2026-12-23)",
      meanDollars: 0.005,
      medianDollars: 0.004,
    });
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
    expect(plain.at(-1)).toBe(
      "                 Reasoning tokens are billed as output and are not in the low figure.",
    );
    expect(plain.join("\n")).not.toContain("bar set");
    expect(plain).toContain("whole run        no price");

    // An earlier reasoning run's output is in the low figure, and the method says so.
    const reasoned = write("reasoned.json", {
      ranAt: "2026-12-12T00:00:00Z",
      model: "openai/gpt-5.6-luna",
      reasoningEffort: "high",
      cases: [{ outputTokens: 700 }],
    });
    const withReasoning = await estimateCommand({
      cases: [bar],
      allCases: [bar],
      policy: POLICY,
      repeat: 1,
      price: { input: 0.2, output: 1.2 },
      maxOutputTokens: 1_000,
      contextChars: 0,
      judgeModel: undefined,
      judgePrice: undefined,
      model: "openai/gpt-5.6-luna",
      reasoningEffort: "high",
      reviewer: "workers-ai openai/gpt-5.6-luna (reasoning high)",
      resultsFiles: [results, reasoned],
      historyPath: join(dir, "none.md"),
      launchBar: false,
      header: [],
    });
    expect(withReasoning).toContain(
      "output tokens    low 700 per review, high 1,000 per call (the cap)",
    );
    expect(withReasoning.at(-1)).toBe(
      "                 Reasoning tokens are billed as output; the low figure includes the earlier run's (reasoning high) as its provider counted them.",
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});

/// <reference types="vite/client" />
import { describe, expect, it, vi } from "vitest";
import type { LlmProvider } from "../src/evaluation/llm-provider";
import { LlmProviderResponseError } from "../src/evaluation/llm-provider";
import {
  type ExpectedFinding,
  type Judge,
  MODEL_PRICES,
  MeteredProvider,
  type ReviewCase,
  buildJudgeMessages,
  diffFiles,
  dollars,
  explainCase,
  llmJudge,
  locateInText,
  locationAgrees,
  locationJudge,
  mapPool,
  parseJudgePairs,
  reportedFindings,
  reviewCase,
  scoreCase,
  summarize,
  validateCase,
} from "../src/evaluation/review-eval";
import type { EvalResult, Evaluator } from "../src/evaluation/types";
import { CANARY_CASES } from "../src/services/evaluation-health";
import type { Logger } from "../src/utils/logger";
import { err, ok } from "../src/utils/result";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;

const DIFF = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,3 @@
 one
+two
 three
diff --git a/docs/b.md b/docs/b.md
new file mode 100644
--- /dev/null
+++ b/docs/b.md
@@ -0,0 +1 @@
+text
`;

const expected: ExpectedFinding = {
  file: "src/a.ts",
  lines: [20, 24],
  category: "correctness",
  severity: "major",
  summary: "off by one",
};

const testCase: ReviewCase = {
  name: "case",
  diff: DIFF,
  shouldPass: false,
  expected: [expected, { ...expected, file: "docs/b.md", lines: [1, 1], severity: "minor" }],
};

const result = (issues: string[], passed = false): EvalResult => ({
  score: passed ? 1 : 0.2,
  passed,
  reason: "r",
  issues,
});

describe("diffFiles and locateInText", () => {
  it("lists the new-side paths of a diff", () => {
    expect(diffFiles(DIFF)).toEqual(["src/a.ts", "docs/b.md"]);
  });

  it("reads file, line and range in the forms models write them", () => {
    const files = diffFiles(DIFF);
    expect(locateInText("src/a.ts:21 drops the last row", files)).toEqual({
      file: "src/a.ts",
      line: 21,
    });
    expect(locateInText("In src/a.ts:20-26 the loop", files)).toEqual({
      file: "src/a.ts",
      line: 20,
      endLine: 26,
    });
    expect(locateInText("a.ts line 7 is wrong", files)).toEqual({ file: "src/a.ts", line: 7 });
    expect(locateInText("see docs/b.md", files)).toEqual({ file: "docs/b.md" });
  });

  it("ignores paths the diff does not touch, and a backwards range", () => {
    const files = diffFiles(DIFF);
    expect(locateInText("package.json:3 pins it; src/a.ts:9-2", files)).toEqual({
      file: "src/a.ts",
      line: 9,
    });
    expect(locateInText("no location at all", files)).toEqual({});
  });
});

describe("reportedFindings", () => {
  it("drops what the evaluator says about itself", () => {
    const found = reportedFindings(
      result([
        "src/a.ts:21 off by one",
        "Diff truncated for review: evaluated first 24000 of 90000 chars",
        "Model response (12 chars) was not a valid verdict object",
      ]),
      DIFF,
    );
    expect(found).toEqual([{ file: "src/a.ts", line: 21, text: "src/a.ts:21 off by one" }]);
  });

  it("treats a verdict with no issues as no findings", () => {
    expect(reportedFindings({ score: 1, passed: true, reason: "ok" }, DIFF)).toEqual([]);
  });
});

describe("locationAgrees", () => {
  it("is unknown without a file, no for another file, yes for the file alone", () => {
    expect(locationAgrees({ text: "x" }, expected)).toBe("unknown");
    expect(locationAgrees({ file: "docs/b.md", text: "x" }, expected)).toBe("no");
    expect(locationAgrees({ file: "src/a.ts", text: "x" }, expected)).toBe("yes");
  });

  it("accepts lines within the tolerance and rejects lines beyond it", () => {
    expect(locationAgrees({ file: "src/a.ts", line: 15, text: "x" }, expected)).toBe("yes");
    expect(locationAgrees({ file: "src/a.ts", line: 29, text: "x" }, expected)).toBe("yes");
    expect(locationAgrees({ file: "src/a.ts", line: 30, text: "x" }, expected)).toBe("no");
    expect(locationAgrees({ file: "src/a.ts", line: 1, endLine: 16, text: "x" }, expected)).toBe(
      "yes",
    );
    expect(locationAgrees({ file: "src/a.ts", line: 1, endLine: 14, text: "x" }, expected)).toBe(
      "no",
    );
  });
});

describe("the judge", () => {
  it("numbers both lists in its prompt", () => {
    const [system, user] = buildJudgeMessages([expected], [{ text: "loop stops early" }]);
    expect(system?.role).toBe("system");
    expect(user?.content).toContain("0. [src/a.ts:20-24] off by one");
    expect(user?.content).toContain("REPORTED:\n0. loop stops early");
  });

  it("keeps only in-range, one-to-one pairs, and reads JSON wrapped in prose", () => {
    expect(
      parseJudgePairs('Sure: {"pairs": [[0,1],[0,0],[1,1],[2,0],[1,0],[1.5,0]]}', 2, 2),
    ).toEqual([
      [0, 1],
      [1, 0],
    ]);
  });

  it("matches nothing when the answer cannot be read", () => {
    expect(parseJudgePairs("no", 1, 1)).toEqual([]);
    expect(parseJudgePairs("{not json}", 1, 1)).toEqual([]);
    expect(parseJudgePairs('{"pairs": "all"}', 1, 1)).toEqual([]);
    expect(parseJudgePairs('{"pairs": [[0]]}', 1, 1)).toEqual([]);
  });

  it("asks the model, and skips the call when either side is empty", async () => {
    const run = vi.fn<LlmProvider["run"]>().mockResolvedValue(ok({ text: '{"pairs":[[0,0]]}' }));
    const judge = llmJudge({ run }, "judge-model");
    expect(await judge([expected], [{ text: "a" }])).toEqual([[0, 0]]);
    expect(run).toHaveBeenCalledWith("judge-model", expect.any(Array), { maxOutputTokens: 8_000 });
    expect(await judge([], [{ text: "a" }])).toEqual([]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("surfaces a judge that cannot answer, instead of scoring it as no match", async () => {
    const run = vi
      .fn<LlmProvider["run"]>()
      .mockResolvedValue(err(new LlmProviderResponseError("provider returned HTTP 500")));
    await expect(llmJudge({ run }, "m")([expected], [{ text: "a" }])).rejects.toThrow("HTTP 500");
  });

  it("can judge by location alone", async () => {
    const pairs = await locationJudge(
      [expected, { ...expected, lines: [100, 101] }],
      [
        { file: "src/a.ts", text: "no line" },
        { file: "src/a.ts", line: 22, text: "x" },
      ],
    );
    expect(pairs).toEqual([[0, 1]]);
  });
});

describe("scoreCase", () => {
  const usage = { inputTokens: 100, outputTokens: 20, latencyMs: 5 };
  // Pairs every expected finding with the reported finding at the same index.
  const sameIndex: Judge = async (e, r) =>
    e.slice(0, r.length).map((_, i) => [i, i] as [number, number]);

  it("counts a finding found only when its location does not contradict it", async () => {
    const score = await scoreCase(
      testCase,
      ok(result(["src/a.ts:22 off by one", "the doc is wrong", "src/a.ts:1 unrelated"])),
      sameIndex,
      usage,
    );
    expect(score).toMatchObject({
      expected: 2,
      found: 1,
      foundAnywhere: 2,
      reported: 3,
      falsePositives: 1,
      matched: [0],
      passed: false,
      inputTokens: 100,
    });
    expect(score.pairs).toHaveLength(2);
    expect(explainCase(testCase, score)).toEqual([
      expect.stringMatching(/^ {2}FOUND {5}\[major\] src\/a\.ts:20-24 off by one$/),
      expect.stringMatching(/^ {12}reported src\/a\.ts:22 /),
      expect.stringMatching(/^ {2}FOUND {5}\[minor\] docs\/b\.md:1-1 off by one$/),
      expect.stringMatching(/^ {12}reported \?:\? the doc is wrong/),
      expect.stringMatching(/^ {2}EXTRA {5}src\/a\.ts:1 /),
    ]);
  });

  it("scores a provider error as nothing found and no verdict", async () => {
    const score = await scoreCase(
      testCase,
      err(new LlmProviderResponseError("provider returned HTTP 500")),
      sameIndex,
      usage,
    );
    expect(score).toMatchObject({ error: "provider returned HTTP 500", found: 0, reported: 0 });
    expect(score.passed).toBeUndefined();
  });
});

describe("summarize and pricing", () => {
  const base = {
    shouldPass: false,
    expected: 2,
    found: 1,
    foundAnywhere: 2,
    reported: 3,
    falsePositives: 1,
    matched: [0],
    pairs: [] as Array<[number, number]>,
    findings: [],
    inputTokens: 1_000,
    outputTokens: 100,
  };

  it("reports recall over all expected findings, and the median latency", () => {
    const summary = summarize(
      [
        { ...base, name: "a", passed: false, latencyMs: 10 },
        { ...base, name: "b", passed: true, latencyMs: 30, found: 0, foundAnywhere: 0 },
        { ...base, name: "c", latencyMs: 20, error: "x", expected: 0, found: 0, foundAnywhere: 0 },
        {
          ...base,
          name: "d",
          shouldPass: true,
          passed: true,
          latencyMs: 40,
          expected: 0,
          found: 0,
          foundAnywhere: 0,
        },
      ],
      { input: 1, output: 10 },
    );
    expect(summary).toMatchObject({
      cases: 4,
      expected: 4,
      recall: 0.25,
      recallAnywhere: 0.5,
      falsePositivesPerCase: 1,
      verdictAccuracy: 0.5,
      errors: 1,
      inputTokensPerCase: 1_000,
      latencyMsMedian: 25,
    });
    expect(summary.dollarsPerReview).toBeCloseTo(0.002);
  });

  it("gives no dollar figure without a price, and zeros for no cases", () => {
    expect(summarize([]).dollarsPerReview).toBeUndefined();
    expect(summarize([])).toMatchObject({ recall: 0, latencyMsMedian: 0 });
  });

  it("prices the gate's default model", () => {
    const scout = MODEL_PRICES["@cf/meta/llama-4-scout-17b-16e-instruct"];
    expect(scout).toBeDefined();
    if (scout)
      expect(dollars({ inputTokens: 1_000_000, outputTokens: 0 }, scout)).toBe(scout.input);
  });
});

describe("MeteredProvider", () => {
  it("adds up input and output tokens, including a billed failure", async () => {
    const run = vi
      .fn<LlmProvider["run"]>()
      .mockResolvedValueOnce(ok({ text: "a", usage: { inputTokens: 10, outputTokens: 2 } }))
      .mockResolvedValueOnce(
        err(
          new LlmProviderResponseError("truncated", undefined, { inputTokens: 5, outputTokens: 1 }),
        ),
      )
      .mockResolvedValueOnce(ok({ text: "b" }));
    const metered = new MeteredProvider({ run });
    await metered.run("m", []);
    await metered.run("m", []);
    await metered.run("m", []);
    expect(metered.meter).toEqual({ calls: 3, inputTokens: 15, outputTokens: 3, unmetered: 1 });
    metered.reset();
    expect(metered.meter).toEqual({ calls: 0, inputTokens: 0, outputTokens: 0, unmetered: 0 });
  });
});

describe("reviewCase", () => {
  it("hands the evaluator the case's diff and the policy", async () => {
    const evaluate = vi.fn<Evaluator["evaluate"]>().mockResolvedValue(ok(result([])));
    const policy = { evaluators: [{ type: "llm" as const }] };
    await reviewCase({ evaluate }, testCase, policy, logger);
    expect(evaluate).toHaveBeenCalledWith(DIFF, policy, logger);
  });
});

describe("validateCase", () => {
  it("accepts a well-formed case", () => {
    expect(validateCase(testCase)).toEqual([]);
  });

  it("reports a malformed expected list instead of throwing", () => {
    expect(validateCase({ ...testCase, expected: {} })).toContain("expected is not a list");
    expect(validateCase({ ...testCase, expected: "x" })).toContain("expected is not a list");
    expect(validateCase({ ...testCase, expected: [null, 3] })).toEqual([
      "expected[0] is not an object",
      "expected[1] is not an object",
    ]);
  });

  it("names each problem", () => {
    expect(validateCase(null)).toEqual(["not an object"]);
    expect(
      validateCase({
        name: "",
        diff: "nope",
        shouldPass: "yes",
        expected: [{ file: "x", lines: [3, 1], severity: "huge", summary: "" }],
      }),
    ).toEqual([
      "name is missing",
      "diff is not a unified git diff",
      "shouldPass is not a boolean",
      "expected[0].file is not in the diff",
      "expected[0].lines is not a range",
      "expected[0].severity is unknown",
      "expected[0].summary is missing",
    ]);
    expect(validateCase({ ...testCase, shouldPass: true })).toEqual([
      "a case that should pass expects a blocker or major finding",
    ]);
    expect(validateCase({ ...testCase, expected: [{ ...expected, severity: "minor" }] })).toEqual([
      "a case that should fail expects no blocker or major finding",
    ]);
    // With no findings the case checks the verdict alone, as the canary's unsound change does.
    expect(validateCase({ ...testCase, expected: [] })).toEqual([]);
  });
});

describe("the suite's cases", () => {
  // Read by Vite rather than node:fs, which the Workers tsconfig does not type.
  const files = import.meta.glob<string>("./review-eval/cases/*.json", {
    eager: true,
    query: "?raw",
    import: "default",
  });
  const entries = Object.entries(files).map(
    ([path, raw]) => [path.split("/").pop() ?? path, JSON.parse(raw) as ReviewCase] as const,
  );

  it("has cases with findings and clean negatives", () => {
    const cases = entries.map(([, c]) => c);
    expect(cases.length).toBeGreaterThan(10);
    expect(cases.some((c) => (c.expected ?? []).length > 0)).toBe(true);
    expect(cases.some((c) => c.shouldPass && (c.expected ?? []).length === 0)).toBe(true);
    expect(new Set(cases.map((c) => c.name)).size).toBe(cases.length);
  });

  it.each(entries)("%s is well formed and named after its file", (file, parsed) => {
    expect(validateCase(parsed)).toEqual([]);
    expect(`${parsed.name}.json`).toBe(file);
  });

  it("the canary's cases are valid suite cases too", () => {
    for (const c of CANARY_CASES) expect(validateCase(c)).toEqual([]);
  });
});

describe("mapPool", () => {
  it("keeps the items' order and never runs more than the limit at once", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapPool([30, 5, 20, 1, 10], 2, async (ms) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, ms));
      running -= 1;
      return ms * 2;
    });
    expect(out).toEqual([60, 10, 40, 2, 20]);
    expect(peak).toBe(2);
  });

  it("treats a limit below one as one, and an empty list as nothing to do", async () => {
    expect(await mapPool([1, 2], 0, async (n) => n + 1)).toEqual([2, 3]);
    expect(await mapPool([], 4, async (n: number) => n)).toEqual([]);
  });
});

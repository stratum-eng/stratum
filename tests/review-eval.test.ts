/// <reference types="vite/client" />
import { describe, expect, it, vi } from "vitest";
import type { LlmProvider } from "../src/evaluation/llm-provider";
import { LlmProviderResponseError } from "../src/evaluation/llm-provider";
import {
  type CaseScore,
  type ExpectedFinding,
  type Judge,
  MODEL_PRICES,
  MeteredProvider,
  type ReviewCase,
  buildJudgeMessages,
  countPairs,
  diffFiles,
  dollars,
  explainCase,
  knownKeys,
  llmJudge,
  locateInText,
  locationAgrees,
  locationJudge,
  mapPool,
  parseJudgePairs,
  placed,
  reportedFindings,
  rescoreCase,
  reviewCase,
  scoreCase,
  spread,
  summarize,
  summarizeRounds,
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
  it("is unknown without a file, other-file for another changed file, yes for the file alone", () => {
    expect(locationAgrees({ text: "x" }, expected)).toBe("unknown");
    expect(locationAgrees({ file: "docs/b.md", text: "x" }, expected)).toBe("other-file");
    expect(locationAgrees({ file: "src/a.ts", text: "x" }, expected)).toBe("yes");
  });

  it("accepts lines within ten either side and rejects lines beyond", () => {
    expect(locationAgrees({ file: "src/a.ts", line: 10, text: "x" }, expected)).toBe("yes");
    expect(locationAgrees({ file: "src/a.ts", line: 34, text: "x" }, expected)).toBe("yes");
    expect(locationAgrees({ file: "src/a.ts", line: 35, text: "x" }, expected)).toBe("no");
    expect(locationAgrees({ file: "src/a.ts", line: 1, endLine: 10, text: "x" }, expected)).toBe(
      "yes",
    );
    expect(locationAgrees({ file: "src/a.ts", line: 1, endLine: 9, text: "x" }, expected)).toBe(
      "no",
    );
  });

  it("counts as placed in the same lines or in another changed file, not far off or nowhere", () => {
    expect(placed({ file: "src/a.ts", line: 30, text: "x" }, expected)).toBe(true);
    expect(placed({ file: "docs/b.md", line: 1, text: "x" }, expected)).toBe(true);
    expect(placed({ file: "src/a.ts", line: 90, text: "x" }, expected)).toBe(false);
    expect(placed({ text: "x" }, expected)).toBe(false);
  });
});

describe("the judge", () => {
  it("numbers both lists in its prompt", () => {
    const [system, user] = buildJudgeMessages([expected], [{ text: "loop stops early" }]);
    expect(system?.role).toBe("system");
    expect(user?.content).toContain("0. [src/a.ts:20-24] off by one");
    expect(user?.content).toContain("REPORTED:\n0. loop stops early");
  });

  it("lists a known false alarm with no place by its claim alone", () => {
    const [, user] = buildJudgeMessages(
      [
        expected,
        {
          ...expected,
          file: "",
          lines: [0, 0],
          summary: "says the cache leaks",
        },
      ],
      [{ text: "a" }],
    );
    expect(user?.content).toContain("1. says the cache leaks");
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
      falsePositives: 0,
      unlisted: 1,
      matched: [0],
      passed: false,
      inputTokens: 100,
    });
    expect(score.pairs).toHaveLength(2);
    expect(score.known).toEqual([
      "expected src/a.ts:20-24 off by one",
      "expected docs/b.md:1-1 off by one",
    ]);
    expect(explainCase(testCase, score)).toEqual([
      expect.stringMatching(/^ {2}FOUND {5}\[major\] src\/a\.ts:20-24 off by one$/),
      expect.stringMatching(/^ {12}reported src\/a\.ts:22 /),
      expect.stringMatching(/^ {2}NO PLACE {2}\[minor\] docs\/b\.md:1-1 off by one$/),
      expect.stringMatching(/^ {12}reported \?:\? the doc is wrong/),
      expect.stringMatching(/^ {2}UNLISTED {2}src\/a\.ts:1 /),
    ]);
  });

  it("credits the same problem named in another changed file", async () => {
    const score = await scoreCase(
      testCase,
      ok(result(["docs/b.md:1 the root cause: the doc promises it"])),
      sameIndex,
      usage,
    );
    expect(score).toMatchObject({
      found: 1,
      foundAnywhere: 1,
      unlisted: 0,
      matched: [0],
    });
    expect(explainCase(testCase, score)[0]).toMatch(/^ {2}OTHERFILE /);
  });

  it("counts only a known false alarm reported again as a false positive", async () => {
    const withAlarm: ReviewCase = {
      ...testCase,
      falseAlarms: [{ file: "src/a.ts", lines: [2, 2], summary: "claims two is dead code" }],
    };
    // Expected 0 and the alarm (index 2) are matched; the third finding is on neither list.
    const judge: Judge = async (known) => {
      expect(known).toHaveLength(3);
      expect(known[2]?.summary).toBe("claims two is dead code");
      return [
        [0, 0],
        [2, 1],
      ];
    };
    const score = await scoreCase(
      withAlarm,
      ok(result(["src/a.ts:22 off by one", "src/a.ts:2 dead code", "src/a.ts:3 something new"])),
      judge,
      usage,
    );
    expect(score).toMatchObject({
      found: 1,
      foundAnywhere: 1,
      falsePositives: 1,
      unlisted: 1,
      reported: 3,
    });
    expect(explainCase(withAlarm, score)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^ {2}FALSE {5}src\/a\.ts:2 /),
        expect.stringMatching(/^ {12}known false alarm: claims two is dead code/),
        expect.stringMatching(/^ {2}UNLISTED {2}src\/a\.ts:3 /),
      ]),
    );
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

describe("rescoreCase", () => {
  it("re-scores stored pairs under today's location rules", () => {
    const stored: CaseScore = {
      name: "case",
      shouldPass: false,
      passed: false,
      expected: 2,
      // Scored when the tolerance was five lines and another file did not count.
      found: 0,
      foundAnywhere: 2,
      reported: 3,
      falsePositives: 1,
      unlisted: 0,
      matched: [],
      known: knownKeys(testCase),
      pairs: [
        [0, 0],
        [1, 1],
      ],
      findings: [
        { file: "src/a.ts", line: 31, text: "src/a.ts:31 off by one" },
        { file: "src/a.ts", line: 3, text: "src/a.ts:3 the doc is wrong" },
        { text: "something else" },
      ],
      inputTokens: 1,
      outputTokens: 1,
      latencyMs: 1,
    };
    expect(rescoreCase(testCase, stored)).toMatchObject({
      found: 2,
      foundAnywhere: 2,
      falsePositives: 0,
      unlisted: 1,
      matched: [0, 1],
    });
  });

  it("maps stored pairs by entry, so an entry triaged since stays unmatched", () => {
    const alarm = { summary: "claims two is dead code" };
    const stored: CaseScore = {
      name: "case",
      shouldPass: false,
      passed: false,
      expected: 1,
      found: 0,
      foundAnywhere: 0,
      reported: 2,
      falsePositives: 1,
      unlisted: 1,
      matched: [],
      // Judged against [off by one, the alarm]: the alarm was reported.
      known: knownKeys({ ...testCase, expected: [expected], falseAlarms: [alarm] }),
      pairs: [[1, 0]],
      findings: [
        { file: "src/a.ts", line: 2, text: "src/a.ts:2 dead code" },
        { file: "docs/b.md", line: 1, text: "docs/b.md:1 something new" },
      ],
      inputTokens: 1,
      outputTokens: 1,
      latencyMs: 1,
    };
    // Triage has since added a real finding ahead of the alarm.
    const now: ReviewCase = {
      ...testCase,
      expected: [expected, { ...expected, summary: "doc drift" }],
      falseAlarms: [alarm],
    };
    const rescored = rescoreCase(now, stored);
    expect(rescored).toMatchObject({
      expected: 2,
      found: 0,
      foundAnywhere: 0,
      falsePositives: 1,
      unlisted: 1,
      pairs: [[2, 0]],
      known: knownKeys(now),
    });
  });

  it("keeps an expected finding and a false alarm with the same summary apart", () => {
    const alarm = { file: "src/a.ts", lines: [20, 24] as [number, number], summary: "off by one" };
    const both: ReviewCase = { ...testCase, expected: [expected], falseAlarms: [alarm] };
    const keys = knownKeys(both);
    expect(keys[0]).not.toBe(keys[1]);
    const stored: CaseScore = {
      name: "case",
      shouldPass: false,
      passed: false,
      expected: 1,
      found: 0,
      foundAnywhere: 0,
      reported: 1,
      falsePositives: 1,
      unlisted: 0,
      matched: [],
      known: keys,
      // The judge paired the report with the false alarm only.
      pairs: [[1, 0]],
      findings: [{ file: "src/a.ts", line: 22, text: "src/a.ts:22 off by one" }],
      inputTokens: 1,
      outputTokens: 1,
      latencyMs: 1,
    };
    expect(rescoreCase(both, stored)).toMatchObject({
      found: 0,
      falsePositives: 1,
      pairs: [[1, 0]],
    });
  });

  it("refuses a score with no record of its judged entries, and takes shouldPass from the case", () => {
    const old: CaseScore = {
      name: "case",
      shouldPass: true,
      expected: 1,
      found: 0,
      foundAnywhere: 0,
      reported: 0,
      falsePositives: 0,
      unlisted: 0,
      matched: [],
      pairs: [],
      findings: [],
      inputTokens: 1,
      outputTokens: 1,
      latencyMs: 1,
    };
    expect(() => rescoreCase(testCase, old)).toThrow(/predates re-scoring/);
    expect(rescoreCase(testCase, { ...old, known: [] })).toMatchObject({
      shouldPass: false,
      expected: 2,
    });
    expect(rescoreCase(testCase, { ...old, error: "x" })).toMatchObject({
      shouldPass: false,
      expected: 2,
      unlisted: 0,
    });
  });

  it("leaves a case with no verdict as nothing found", () => {
    const counts = countPairs([expected], [], []);
    expect(counts).toEqual({
      found: 0,
      foundAnywhere: 0,
      reported: 0,
      falsePositives: 0,
      unlisted: 0,
      matched: [],
    });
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
    unlisted: 1,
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
      unlistedPerCase: 1,
      verdictAccuracy: 0.5,
      errors: 1,
      inputTokensPerCase: 1_000,
      latencyMsMedian: 25,
    });
    expect(summary.dollarsPerReview).toBeCloseTo(0.002);
  });

  it("averages rounds and keeps each round's figures for the spread", () => {
    const one = { ...base, name: "a", passed: false, latencyMs: 10 };
    const { mean, rounds } = summarizeRounds([
      { ...one, round: 0, found: 2 },
      { ...one, round: 1, found: 0 },
      { ...one, round: 2, found: 1 },
    ]);
    expect(rounds.map((r) => r.recall)).toEqual([1, 0, 0.5]);
    expect(mean).toMatchObject({ cases: 1, expected: 2, recall: 0.5, errors: 0 });
    const withErrors = summarizeRounds([
      { ...one, round: 0, error: "x" },
      { ...one, round: 1, error: "x" },
    ]);
    expect(withErrors.mean.errors).toBe(1);
    expect(spread(rounds, (r) => r.recall)).toEqual([0, 1]);
    expect(spread([], (r) => r.recall)).toEqual([0, 0]);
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
    expect(
      validateCase({
        ...testCase,
        expected: [{ ...expected, severity: "minor" }],
      }),
    ).toEqual(["a case that should fail expects no blocker or major finding"]);
    expect(
      validateCase({
        ...testCase,
        falseAlarms: [
          { summary: "" },
          { file: "x", summary: "s" },
          { summary: "s", lines: [2, 1] },
          4,
        ],
      }),
    ).toEqual([
      "falseAlarms[0].summary is missing",
      "falseAlarms[1].file is not in the diff",
      "falseAlarms[2].lines is not a range",
      "falseAlarms[3] is not an object",
    ]);
    expect(validateCase({ ...testCase, falseAlarms: { summary: "s" } })).toContain(
      "falseAlarms is not a list",
    );
    expect(
      validateCase({
        ...testCase,
        falseAlarms: [{ summary: "claims a leak", file: "src/a.ts" }],
      }),
    ).toEqual([]);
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

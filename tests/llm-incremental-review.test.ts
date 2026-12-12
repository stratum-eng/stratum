/**
 * The AI review on a follow-up push (SI-36): it reads only the commits pushed
 * since the last review, re-checks that review's open findings, and records how
 * far it read only when its verdict covers everything it was given.
 */
import { describe, expect, it, vi } from "vitest";
import { LLMEvaluator, withoutLine } from "../src/evaluation/llm-evaluator";
import type { LlmProvider, LlmResponse, Message } from "../src/evaluation/llm-provider";
import type { EvalPolicy, IncrementalReviewInput } from "../src/evaluation/types";
import type { AppError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { type Result, ok } from "../src/utils/result";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const policy: EvalPolicy = { evaluators: [{ type: "llm", threshold: 0.7 }] };

function fileDiff(path: string, line: string): string {
  return [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1,0 +1,1 @@",
    `+${line}`,
  ].join("\n");
}

const FULL = `${fileDiff("src/a.ts", "export const a = 1;")}\n${fileDiff("src/b.ts", "export const b = 2;")}\n`;
const DELTA = `${fileDiff("src/b.ts", "export const b = 3;")}\n`;
const SINCE = "1".repeat(40);

/** Answers every call with `answer`, and keeps what each call was sent. */
function provider(answer: Record<string, unknown> | string) {
  const sent: Message[][] = [];
  const p: LlmProvider = {
    run: vi.fn(
      async (_model: string, messages: Message[]): Promise<Result<LlmResponse, AppError>> => {
        sent.push(messages);
        return ok({
          text: typeof answer === "string" ? answer : JSON.stringify(answer),
          usage: { inputTokens: 100, outputTokens: 10 },
        });
      },
    ),
  };
  return { p, sent };
}

const incremental = (
  priorFindings: string[],
  priorBlocking: string[] = priorFindings,
): IncrementalReviewInput => ({ sinceSha: SINCE, diff: DELTA, priorFindings, priorBlocking });

describe("LLMEvaluator on a follow-up push", () => {
  it("records a full review when it reads the whole change", async () => {
    const { p, sent } = provider({ score: 0.9, passed: true, reason: "Fine.", issues: [] });
    const result = await new LLMEvaluator(p).evaluate(FULL, policy, logger);
    if (!result.success) throw result.error;
    expect(result.data.passed).toBe(true);
    expect(result.data.review).toEqual({ scope: "full", findings: [], blocking: [] });
    expect(sent[0]?.[1]?.content).toContain("src/a.ts");
  });

  it("reads only the new commits, and lists the open findings to re-check", async () => {
    const { p, sent } = provider({
      score: 0.9,
      passed: true,
      reason: "The fix is correct.",
      issues: [],
      resolved: [1],
    });
    const result = await new LLMEvaluator(p).evaluate(FULL, policy, logger, {
      incrementalReview: incremental(["b is off by one"]),
    });
    if (!result.success) throw result.error;
    const [system, user] = sent[0] ?? [];
    // The system prompt is a full review's, so a follow-up shares its cached prefix.
    expect(system?.content).not.toContain("Follow-up");
    expect(user?.content).toContain(`already reviewed up to commit ${SINCE.slice(0, 12)}`);
    expect(user?.content).toContain("1. b is off by one");
    expect(user?.content).toContain("export const b = 3;");
    expect(user?.content).not.toContain("src/a.ts");
    expect(result.data.passed).toBe(true);
    expect(result.data.reason).toBe("The fix is correct. The earlier finding is resolved.");
    expect(result.data.issues).toBeUndefined();
    expect(result.data.review).toEqual({ scope: "incremental", findings: [], blocking: [] });
  });

  it("keeps the change failing on an earlier finding the new commits do not fix", async () => {
    const { p } = provider({
      score: 0.95,
      passed: true,
      reason: "New code is fine.",
      issues: ["c leaks a handle"],
      resolved: [2],
    });
    const result = await new LLMEvaluator(p).evaluate(FULL, policy, logger, {
      incrementalReview: incremental(["a is unchecked", "b is off by one"]),
    });
    if (!result.success) throw result.error;
    expect(result.data.passed).toBe(false);
    expect(result.data.score).toBeLessThan(0.7);
    expect(result.data.reason).toBe("New code is fine. 1 of 2 earlier findings are still open.");
    expect(result.data.issues).toEqual(["a is unchecked", "c leaks a handle"]);
    // What the next follow-up re-checks: both open findings; only the earlier
    // one failed the change; the new one came with a passing verdict.
    expect(result.data.review).toEqual({
      scope: "incremental",
      findings: ["a is unchecked", "c leaks a handle"],
      blocking: ["a is unchecked"],
    });
  });

  it("lists an earlier finding that never blocked again, without failing on it", async () => {
    const { p } = provider({ score: 0.9, passed: true, reason: "Fine.", resolved: [] });
    const result = await new LLMEvaluator(p).evaluate(FULL, policy, logger, {
      incrementalReview: incremental(["[nit] src/a.ts:1 Name (style, confidence 0.9)"], []),
    });
    if (!result.success) throw result.error;
    expect(result.data.passed).toBe(true);
    expect(result.data.issues).toEqual(["[nit] src/a.ts Name (style, confidence 0.9)"]);
    expect(result.data.review).toEqual({
      scope: "incremental",
      findings: ["[nit] src/a.ts Name (style, confidence 0.9)"],
      blocking: [],
    });
  });

  it("treats a verdict that says nothing about earlier findings as fixing none", async () => {
    const { p } = provider({ score: 1, passed: true, reason: "LGTM." });
    const result = await new LLMEvaluator(p).evaluate(FULL, policy, logger, {
      incrementalReview: incremental(["b is off by one"]),
    });
    if (!result.success) throw result.error;
    expect(result.data.passed).toBe(false);
    expect(result.data.issues).toEqual(["b is off by one"]);
  });

  it("ignores resolved entries that are not earlier findings", async () => {
    const { p } = provider({ score: 1, passed: true, reason: "ok", resolved: [0, 2, "1", 1.5] });
    const result = await new LLMEvaluator(p).evaluate(FULL, policy, logger, {
      incrementalReview: incremental(["b is off by one"]),
    });
    if (!result.success) throw result.error;
    expect(result.data.passed).toBe(false);
  });

  it("passes a follow-up with nothing to re-check on the new code alone", async () => {
    const { p } = provider({ score: 0.8, passed: true, reason: "Fine." });
    const result = await new LLMEvaluator(p).evaluate(FULL, policy, logger, {
      incrementalReview: incremental([]),
    });
    if (!result.success) throw result.error;
    expect(result.data.passed).toBe(true);
    expect(result.data.reason).toBe("Fine.");
    expect(result.data.review).toEqual({ scope: "incremental", findings: [], blocking: [] });
  });

  it("marks nothing as reviewed when the verdict cannot be read", async () => {
    const { p } = provider("not json");
    const result = await new LLMEvaluator(p).evaluate(FULL, policy, logger, {
      incrementalReview: incremental(["b is off by one"]),
    });
    if (!result.success) throw result.error;
    expect(result.data.passed).toBe(false);
    expect(result.data.review).toBeUndefined();
  });

  it("carries forward only the findings that fail the change", async () => {
    const { p } = provider({
      score: 0.4,
      summary: "One real bug.",
      findings: [
        {
          file: "src/b.ts",
          line: 1,
          severity: "major",
          category: "correctness",
          title: "Off by one",
          body: "Reads past the end.",
          confidence: 0.9,
        },
        {
          file: "src/b.ts",
          line: 1,
          severity: "nit",
          category: "style",
          title: "Name",
          body: "Could be clearer.",
          confidence: 0.9,
        },
      ],
    });
    const result = await new LLMEvaluator(p).evaluate(FULL, policy, logger);
    if (!result.success) throw result.error;
    expect(result.data.passed).toBe(false);
    expect(result.data.issues).toHaveLength(2);
    const major =
      "[major] src/b.ts:1 Off by one: Reads past the end. (correctness, confidence 0.9)";
    expect(result.data.review?.findings).toEqual([
      major,
      "[nit] src/b.ts:1 Name: Could be clearer. (style, confidence 0.9)",
    ]);
    expect(result.data.review?.blocking).toEqual([major]);
  });

  it("marks nothing as reviewed when the review budget stopped short of the diff", async () => {
    // Since SI-34 a diff larger than one call is read in parts, never
    // truncated; what can still leave part of it unread is `maxReviewChars`.
    const { p } = provider({ score: 1, summary: "Fine.", findings: [] });
    const big = `${["src/c.ts", "src/d.ts"].map((path) => fileDiff(path, "x".repeat(1_500))).join("\n")}\n`;
    const result = await new LLMEvaluator(p).evaluate(
      big,
      { evaluators: [{ type: "llm", threshold: 0.7, maxDiffChars: 1_000, maxReviewChars: 1_000 }] },
      logger,
    );
    if (!result.success) throw result.error;
    expect(result.data.passed).toBe(false);
    expect(result.data.review).toBeUndefined();
  });

  it("marks a diff larger than one call as reviewed once every part has read it", async () => {
    const { p } = provider({ score: 1, summary: "Fine.", findings: [] });
    const big = `${fileDiff("src/c.ts", "x".repeat(30_000))}\n`;
    const result = await new LLMEvaluator(p).evaluate(big, policy, logger);
    if (!result.success) throw result.error;
    expect(result.data.passed).toBe(true);
    expect(result.data.review).toEqual({ scope: "full", findings: [], blocking: [] });
  });

  it("carries an unfixed finding forward without the line it was first reported at", async () => {
    const major =
      "[major] src/b.ts:12-14 Off by one: Reads past the end. (correctness, confidence 0.9)";
    const { p } = provider({ score: 1, summary: "New code is fine.", findings: [], resolved: [] });
    const result = await new LLMEvaluator(p).evaluate(FULL, policy, logger, {
      incrementalReview: incremental([major]),
    });
    if (!result.success) throw result.error;
    const moved = "[major] src/b.ts Off by one: Reads past the end. (correctness, confidence 0.9)";
    expect(result.data.passed).toBe(false);
    expect(result.data.issues).toEqual([moved]);
    expect(result.data.review).toEqual({
      scope: "incremental",
      findings: [moved],
      blocking: [moved],
    });
  });
});

describe("withoutLine", () => {
  it("drops a finding's line or range and leaves anything else alone", () => {
    expect(withoutLine("[nit] a:b.ts:3 Name (style, confidence 0.5)")).toBe(
      "[nit] a:b.ts Name (style, confidence 0.5)",
    );
    expect(withoutLine("[minor] src/x.ts Title (general, confidence 0.5)")).toBe(
      "[minor] src/x.ts Title (general, confidence 0.5)",
    );
    expect(withoutLine("src/b.ts:3 is wrong")).toBe("src/b.ts:3 is wrong");
  });
});

describe("a follow-up keeps only what is new (SI-145)", () => {
  const finding = (over: Record<string, unknown>) => ({
    file: "src/b.ts",
    line: 1,
    severity: "minor",
    category: "docs",
    title: "Wording",
    body: "Could be clearer.",
    confidence: 0.9,
    ...over,
  });

  it("drops a minor finding on a line the new commits did not change, keeps a major one", async () => {
    const { p } = provider({
      score: 0.9,
      summary: "Mostly fine.",
      findings: [
        finding({ file: "src/a.ts", title: "Old wording" }),
        finding({ title: "New wording" }),
        finding({ file: "src/a.ts", severity: "major", category: "correctness", title: "Bug" }),
      ],
    });
    const result = await new LLMEvaluator(p).evaluate(FULL, policy, logger, {
      incrementalReview: incremental([], []),
    });
    if (!result.success) throw result.error;
    const issues = (result.data.issues ?? []).join("\n");
    expect(issues).toContain("New wording");
    expect(issues).toContain("Bug");
    expect(issues).not.toContain("Old wording");
  });

  it("drops a new finding that repeats an earlier one", async () => {
    const earlier = "[minor] src/b.ts:2 Wording: Was unclear. (docs, confidence 0.8)";
    const { p } = provider({
      score: 0.9,
      summary: "Same as before.",
      findings: [finding({ title: "Wording again" })],
    });
    const result = await new LLMEvaluator(p).evaluate(FULL, policy, logger, {
      incrementalReview: incremental([earlier], []),
    });
    if (!result.success) throw result.error;
    const issues = result.data.issues ?? [];
    expect(issues.filter((issue) => issue.includes("Wording"))).toEqual([
      "[minor] src/b.ts Wording: Was unclear. (docs, confidence 0.8)",
    ]);
  });

  it("does not let a resolved earlier finding hide a different one near it", async () => {
    const earlier =
      "[major] src/b.ts:1 Off by one: Reads past the end. (correctness, confidence 0.9)";
    const { p } = provider({
      score: 0.4,
      summary: "Fixed one, found another.",
      resolved: [1],
      findings: [finding({ severity: "major", category: "correctness", title: "Null deref" })],
    });
    const result = await new LLMEvaluator(p).evaluate(FULL, policy, logger, {
      incrementalReview: incremental([earlier]),
    });
    if (!result.success) throw result.error;
    expect((result.data.issues ?? []).join("\n")).toContain("Null deref");
    expect((result.data.review?.blocking ?? []).join("\n")).toContain("Null deref");
  });

  it("matches an earlier finding whose title holds a colon", async () => {
    const earlier = "[minor] src/b.ts Retry: handle timeout: Waits forever. (docs, confidence 0.8)";
    const { p } = provider({
      score: 0.9,
      summary: "Same again.",
      findings: [finding({ line: undefined, title: "Retry: handle timeout" })],
    });
    const result = await new LLMEvaluator(p).evaluate(FULL, policy, logger, {
      incrementalReview: incremental([earlier], []),
    });
    if (!result.success) throw result.error;
    expect((result.data.issues ?? []).filter((i) => i.includes("Retry"))).toEqual([earlier]);
  });

  it("keeps every finding of a first review, wherever it is", async () => {
    const { p } = provider({
      score: 0.9,
      summary: "Fine.",
      findings: [finding({ file: "src/a.ts", title: "Old wording" })],
    });
    const result = await new LLMEvaluator(p).evaluate(FULL, policy, logger);
    if (!result.success) throw result.error;
    expect((result.data.issues ?? []).join("\n")).toContain("Old wording");
  });

  it("carries the earlier findings forward when the commits only merged the project", async () => {
    const { p } = provider({ score: 0.9, passed: true, reason: "x", issues: [] });
    const result = await new LLMEvaluator(p).evaluate(FULL, policy, logger, {
      incrementalReview: {
        ...incremental(["[nit] src/b.ts Name (style, confidence 0.9)"], []),
        diff: "",
      },
    });
    if (!result.success) throw result.error;
    expect(p.run).not.toHaveBeenCalled();
    expect(result.data.passed).toBe(true);
    expect(result.data.reason).toBe(
      "No AI review needed: the new commits only merge the project's default branch, so the change is what the last review read. 1 of 1 earlier finding is still open.",
    );
    expect(result.data.review?.findings).toEqual(["[nit] src/b.ts Name (style, confidence 0.9)"]);
  });
});

describe("changedLinesByFile", () => {
  it("counts a deleted file's removals under its old path", async () => {
    const { changedLinesByFile } = await import("../src/evaluation/review-findings");
    const diff = [
      "diff --git a/docs/old.md b/docs/old.md",
      "deleted file mode 100644",
      "--- a/docs/old.md",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-one",
      "-two",
    ].join("\n");
    expect(changedLinesByFile(diff).get("docs/old.md")?.size).toBeGreaterThan(0);
  });
});

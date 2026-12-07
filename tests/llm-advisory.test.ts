/**
 * An advisory AI review (SI-33): `advisory: true` on the `llm` entry keeps the
 * review's findings and cost but never lets its verdict fail the change, and
 * its reason says what a blocking review would have decided.
 */
import { describe, expect, it, vi } from "vitest";
import { parsePolicyContent } from "../src/evaluation/policy-loader";
import type { EvalResult, Evaluator, LlmEvaluatorConfig } from "../src/evaluation/types";
import { reviewWasComplete } from "../src/github/inline-review";
import {
  ADVISORY_WOULD_FAIL,
  ADVISORY_WOULD_PASS,
  advisoryResult,
  runEvaluation,
} from "../src/services/change-flow";
import type { Logger } from "../src/utils/logger";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const returning = (data: EvalResult): Evaluator => ({
  evaluate: async () => ({ success: true, data }),
});
const passes = returning({ score: 1, passed: true, reason: "ok" });
const blocks = returning({
  score: 0.2,
  passed: false,
  reason: "One blocking finding.",
  issues: ["[major] src/a.ts:3 Null check missing"],
  usdMicros: 9_000,
});

describe("llm advisory in the policy file", () => {
  function llmEntry(yaml: string): LlmEvaluatorConfig | undefined {
    const parsed = parsePolicyContent(yaml, "yaml", logger);
    if (parsed.status !== "ok") throw new Error(`policy did not parse: ${parsed.status}`);
    const entry = parsed.policy.evaluators.find((e) => e.type === "llm");
    return entry?.type === "llm" ? entry : undefined;
  }

  it("reads true, and leaves false or a malformed value as blocking", () => {
    expect(llmEntry("evaluators:\n  - type: llm\n    advisory: true\n")?.advisory).toBe(true);
    expect(llmEntry("evaluators:\n  - type: llm\n    advisory: false\n")?.advisory).toBeUndefined();
    expect(llmEntry("evaluators:\n  - type: llm\n    advisory: yes-please\n")?.advisory).toBe(
      undefined,
    );
  });
});

describe("runEvaluation with an advisory review", () => {
  it("passes the change a failing review would have held, keeping findings and cost", async () => {
    const { evalRuns, evalResult } = await runEvaluation(
      [
        { type: "secret_scan", evaluator: passes },
        { type: "llm", evaluator: blocks },
      ],
      "diff",
      { evaluators: [{ type: "llm", advisory: true }] },
      logger,
    );
    const llm = evalRuns.find((r) => r.evaluatorType === "llm")?.result;
    expect(llm).toMatchObject({
      passed: true,
      score: 0.2,
      reason: `${ADVISORY_WOULD_FAIL} One blocking finding.`,
      issues: ["[major] src/a.ts:3 Null check missing"],
      usdMicros: 9_000,
    });
    expect(evalResult.passed).toBe(true);
    expect(evalResult.issues).toEqual(["[major] src/a.ts:3 Null check missing"]);
    // What it would have decided stays in the change's own reason.
    expect(evalResult.reason).toContain(`${ADVISORY_WOULD_FAIL} One blocking finding.`);
  });

  it("does not count a failed-closed advisory review as a complete one", () => {
    const timedOut = advisoryResult({ score: 0, passed: false, reason: "llm timed out" });
    expect(timedOut.passed).toBe(true);
    // No findings and its own verdict failed: earlier findings must stay open.
    expect(reviewWasComplete([timedOut], [0])).toBe(false);
    // A failing advisory review that did report findings read the change.
    expect(reviewWasComplete([timedOut], [2])).toBe(true);
    expect(reviewWasComplete([advisoryResult({ score: 1, passed: true, reason: "ok" })], [0])).toBe(
      true,
    );
  });

  it("says a passing review would have passed", () => {
    expect(advisoryResult({ score: 1, passed: true, reason: "ok" }).reason).toBe(
      `${ADVISORY_WOULD_PASS} ok`,
    );
  });

  it("still fails the change on a failed secret scan", async () => {
    const { evalResult } = await runEvaluation(
      [
        { type: "secret_scan", evaluator: returning({ score: 0, passed: false, reason: "leak" }) },
        { type: "llm", evaluator: blocks },
      ],
      "diff",
      { evaluators: [{ type: "llm", advisory: true }] },
      logger,
    );
    expect(evalResult.passed).toBe(false);
  });

  it("leaves a blocking review to fail the change by default", async () => {
    const { evalResult } = await runEvaluation(
      [{ type: "llm", evaluator: blocks }],
      "diff",
      { evaluators: [{ type: "llm" }] },
      logger,
    );
    expect(evalResult.passed).toBe(false);
  });
});

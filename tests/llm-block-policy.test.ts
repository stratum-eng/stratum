/**
 * `llm.block` (SI-131): which finding severities fail a change. Absent, the
 * review is judged as it always was; set, a part that answers with findings
 * passes or fails on them alone.
 */
import { describe, expect, it, vi } from "vitest";
import { LLMEvaluator } from "../src/evaluation/llm-evaluator";
import { WorkersAiProvider } from "../src/evaluation/llm-provider";
import { sanitizeLlmConfig } from "../src/evaluation/policy-loader";
import { blocks } from "../src/evaluation/review-findings";
import type { EvalPolicy, LlmEvaluatorConfig } from "../src/evaluation/types";
import type { AiBinding } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { WORKERS_AI_TEST_MODEL } from "./helpers/llm-models";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const DIFF = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1 +1,2 @@
 export const a = 1;
+export const b = a + 1;
`;

function finding(severity: string, confidence = 0.9) {
  return {
    file: "src/a.ts",
    line: 2,
    severity,
    category: "correctness",
    title: `A ${severity} problem`,
    body: "Explained.",
    confidence,
  };
}

function answer(score: number, findings: ReturnType<typeof finding>[]): AiBinding {
  const text = JSON.stringify({ score, summary: "Reviewed.", findings });
  return { run: vi.fn().mockResolvedValue({ response: text }) };
}

function policy(llm: Partial<LlmEvaluatorConfig> = {}): EvalPolicy {
  return { evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL, ...llm }] };
}

async function review(ai: AiBinding, llm: Partial<LlmEvaluatorConfig> = {}) {
  const result = await new LLMEvaluator(new WorkersAiProvider(ai)).evaluate(
    DIFF,
    policy(llm),
    logger,
  );
  if (!result.success) throw new Error(result.error.message);
  return result.data;
}

describe("blocks", () => {
  it("fails on blocker and major by default, and only on the listed severities when given", () => {
    const major = finding("major") as Parameters<typeof blocks>[0];
    const blocker = finding("blocker") as Parameters<typeof blocks>[0];
    expect(blocks(major)).toBe(true);
    expect(blocks(major, ["blocker"])).toBe(false);
    expect(blocks(blocker, ["blocker"])).toBe(true);
    // The confidence bar still applies.
    expect(blocks(finding("blocker", 0.5) as Parameters<typeof blocks>[0], ["blocker"])).toBe(
      false,
    );
  });
});

describe("llm.block in the policy", () => {
  const providers = new Map() as unknown as Parameters<typeof sanitizeLlmConfig>[2];
  const read = (block: unknown) =>
    sanitizeLlmConfig({ type: "llm", model: WORKERS_AI_TEST_MODEL, block }, logger, providers)
      ?.block;

  it("keeps a list of blocker, or blocker and major, in that order", () => {
    expect(read(["blocker"])).toEqual(["blocker"]);
    expect(read(["major", "blocker"])).toEqual(["blocker", "major"]);
    expect(read(["blocker", "blocker"])).toEqual(["blocker"]);
  });

  it("ignores anything else, which leaves the default", () => {
    expect(read(undefined)).toBeUndefined();
    expect(read([])).toBeUndefined();
    expect(read(["major"])).toBeUndefined();
    expect(read(["blocker", "minor"])).toBeUndefined();
    expect(read("blocker")).toBeUndefined();
    expect(read(["blocker", "major", "blocker", "major"])).toBeUndefined();
  });
});

describe("a review under llm.block", () => {
  it("without block, fails on a major finding and on a low score, as before", async () => {
    expect((await review(answer(0.4, [finding("major")]))).passed).toBe(false);
    expect((await review(answer(0.4, [finding("minor")]))).passed).toBe(false);
  });

  it("with block blocker, passes a change whose findings are only major, and still lists them", async () => {
    const result = await review(answer(0.4, [finding("major")]), { block: ["blocker"] });
    expect(result.passed).toBe(true);
    expect(result.score).toBeGreaterThanOrEqual(0.7);
    expect(result.issues?.some((line) => line.includes("A major problem"))).toBe(true);
  });

  it("with block blocker, still fails on a confident blocker finding", async () => {
    const result = await review(answer(0.9, [finding("major"), finding("blocker")]), {
      block: ["blocker"],
    });
    expect(result.passed).toBe(false);
    expect(result.score).toBeLessThan(0.7);
    expect(result.review?.blocking).toEqual([expect.stringContaining("A blocker problem")]);
  });

  it("with block set, a low score with no blocking finding no longer fails the change", async () => {
    const result = await review(answer(0.3, [finding("minor")]), {
      block: ["blocker", "major"],
    });
    expect(result.passed).toBe(true);
  });
});

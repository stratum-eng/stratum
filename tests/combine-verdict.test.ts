/**
 * SI-33 part 1: the verdict is combined from stored-shape runs by
 * `combineVerdict`, separate from running the evaluators, so a review that
 * finishes in a later job can be combined with the fast gates' runs and give
 * exactly the verdict an inline run gives.
 */
import { describe, expect, it, vi } from "vitest";
import { ADVISORY_WOULD_FAIL } from "../src/evaluation/advisory";
import type { EvalPolicy, EvalResult, Evaluator } from "../src/evaluation/types";
import {
  type BuiltEvaluator,
  type EvaluationRun,
  combineVerdict,
  runEvaluation,
  runEvaluators,
} from "../src/services/change-flow";
import type { Logger } from "../src/utils/logger";
import { ok } from "../src/utils/result";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;

const fixed = (type: string, result: EvalResult): BuiltEvaluator => ({
  type,
  evaluator: { evaluate: async () => ok(result) } as unknown as Evaluator,
});

const pass = (reason = "fine"): EvalResult => ({ score: 1, passed: true, reason });
const fail = (reason: string, score = 0): EvalResult => ({ score, passed: false, reason });

const llmPolicy = (extra: Partial<EvalPolicy> = {}, advisory = false): EvalPolicy =>
  ({
    evaluators: [
      { type: "secret_scan" },
      { type: "diff" },
      { type: "llm", ...(advisory ? { advisory: true } : {}) },
    ],
    ...extra,
  }) as EvalPolicy;

const cases: Array<{ name: string; policy: EvalPolicy; built: BuiltEvaluator[] }> = [
  {
    name: "all passing",
    policy: llmPolicy(),
    built: [fixed("secret_scan", pass()), fixed("diff", pass()), fixed("llm", pass("ok"))],
  },
  {
    name: "a blocking review that fails",
    policy: llmPolicy(),
    built: [
      fixed("secret_scan", pass()),
      fixed("diff", pass()),
      fixed("llm", fail("race in the retry path", 0.2)),
    ],
  },
  {
    name: "an advisory review that would have failed",
    policy: llmPolicy({}, true),
    built: [
      fixed("secret_scan", pass()),
      fixed("diff", pass()),
      fixed("llm", fail("race in the retry path", 0.2)),
    ],
  },
  {
    name: "a failed secret scan under requireAll: false",
    policy: llmPolicy({ requireAll: false }),
    built: [
      fixed("secret_scan", fail("secret found", 0.1)),
      fixed("diff", pass()),
      fixed("llm", pass("ok")),
    ],
  },
  {
    name: "inline comments turned off",
    policy: llmPolicy({ review: { inlineComments: false } } as Partial<EvalPolicy>),
    built: [fixed("secret_scan", pass()), fixed("diff", pass()), fixed("llm", pass("ok"))],
  },
];

describe("combineVerdict", () => {
  for (const { name, policy, built } of cases) {
    it(`gives the inline verdict for ${name}`, async () => {
      const inline = await runEvaluation(built, "diff", policy, logger);
      const runs = await runEvaluators(built, "diff", policy, logger);
      expect(combineVerdict(runs, policy, logger)).toEqual(inline);
    });
  }

  it("combines runs that came from separate passes", async () => {
    const policy = llmPolicy({}, true);
    const fast = await runEvaluators(
      [fixed("secret_scan", pass()), fixed("diff", pass())],
      "diff",
      policy,
      logger,
    );
    const review: EvaluationRun = { evaluatorType: "llm", result: fail("stale read", 0.3) };
    const { evalRuns, evalResult } = combineVerdict([...fast, review], policy, logger);
    // Advisory: the change passes, and the reason keeps what the review would have decided.
    expect(evalResult.passed).toBe(true);
    expect(evalResult.reason).toContain(`${ADVISORY_WOULD_FAIL} stale read`);
    expect(evalRuns.find((run) => run.evaluatorType === "llm")?.result.advisory).toEqual({
      verdictPassed: false,
    });
  });

  it("keeps a failed secret scan failing and caps the score", () => {
    const policy = llmPolicy({ requireAll: false });
    const { evalResult } = combineVerdict(
      [
        { evaluatorType: "secret_scan", result: fail("secret found", 0.1) },
        { evaluatorType: "diff", result: pass() },
      ],
      policy,
      logger,
    );
    expect(evalResult).toMatchObject({ passed: false, score: 0.1 });
    expect(evalResult.reason).toContain("secret found");
  });
});

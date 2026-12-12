/**
 * Dollars per AI review (SI-38): what the budgeted provider charged reaches
 * the evaluator's result, the eval run row, the change page and the eval suite.
 */
import { renderToString } from "hono/jsx/dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BudgetedLlmProvider,
  ReviewCostEvaluator,
  reviewBudgetConfig,
} from "../src/billing/review-budget";
import type { LlmProvider, LlmResponse, Message } from "../src/evaluation/llm-provider";
import { type CaseScore, MODEL_PRICES, summarize } from "../src/evaluation/review-eval";
import type { EvalResult, Evaluator } from "../src/evaluation/types";
import type { OpsAlertEnv } from "../src/services/ops-alerts";
import { evalRunCostColumns, listEvalRuns, recordEvalRuns } from "../src/storage/eval-runs";
import { describeReviewCost, formatReviewUsd } from "../src/ui/format";
import { ChangeDetailPage } from "../src/ui/pages/change-detail";
import { AppError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { type Result, err, ok } from "../src/utils/result";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const SCOUT = "@cf/meta/llama-4-scout-17b-16e-instruct";
const GLM = "@cf/zai-org/glm-5.3";
const messages: Message[] = [{ role: "user", content: "diff" }];

let db: D1Database;
let env: OpsAlertEnv;

beforeEach(() => {
  vi.clearAllMocks();
  db = makeSqliteD1().db;
  env = { DB: db, STATE: makeFakeKV() } as unknown as OpsAlertEnv;
});

function provider(usage: LlmResponse["usage"]): LlmProvider {
  return {
    run: vi.fn(
      async (): Promise<Result<LlmResponse, AppError>> =>
        ok({ text: JSON.stringify({ score: 1, passed: true, reason: "fine" }), usage }),
    ),
  };
}

function budgeted(inner: LlmProvider): BudgetedLlmProvider {
  return new BudgetedLlmProvider(inner, {
    env,
    logger,
    config: reviewBudgetConfig({}),
    subject: { projectId: "proj_1", namespace: "@acme", projectName: "@acme/api" },
    now: () => new Date("2026-12-06T16:00:00.000Z"),
  });
}

describe("BudgetedLlmProvider.takeSpentUsd", () => {
  it("adds up every call since it was last read, cached input at its rate", async () => {
    const p = budgeted(
      provider({ inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 500_000 }),
    );
    await p.run(GLM, messages);
    await p.run(GLM, messages);
    // GLM-5.3: 500k at $1.40/M + 500k at $0.26/M = $0.83, twice.
    expect(p.takeSpentUsd()).toBeCloseTo(1.66);
    expect(p.takeSpentUsd()).toBe(0);
  });
});

describe("ReviewCostEvaluator", () => {
  /** An evaluator that spends through `p` the way the LLM evaluator does. */
  function spending(p: BudgetedLlmProvider, calls: number): Evaluator {
    return {
      evaluate: async () => {
        for (let i = 0; i < calls; i++) await p.run(SCOUT, messages);
        return ok({
          score: 1,
          passed: true,
          reason: "fine",
          costs: [{ kind: "llm_tokens", quantity: 2_000 * calls }],
        });
      },
    };
  }

  it("attaches what this review cost, every part included", async () => {
    const p = budgeted(provider({ inputTokens: 1_000, outputTokens: 1_000 }));
    const evaluator = new ReviewCostEvaluator(spending(p, 3), p);
    const result = await evaluator.evaluate("diff", { evaluators: [] }, logger);
    expect(result.success).toBe(true);
    if (!result.success) return;
    // Scout: 1k in at $0.27/M + 1k out at $0.85/M = $0.00112 per call.
    expect(result.data.usdMicros).toBe(3_360);
    expect(result.data.llmModel).toBe(SCOUT);
  });

  it("names every model the review was charged for", async () => {
    const p = budgeted(provider({ inputTokens: 1_000, outputTokens: 1_000 }));
    const twoModels: Evaluator = {
      evaluate: async () => {
        await p.run(SCOUT, messages);
        await p.run(GLM, messages);
        await p.run(SCOUT, messages);
        return ok({ score: 1, passed: true, reason: "fine" });
      },
    };
    const result = await new ReviewCostEvaluator(twoModels, p).evaluate(
      "diff",
      { evaluators: [] },
      logger,
    );
    expect(result.success && result.data.llmModel).toBe([GLM, SCOUT].sort().join(", "));
  });

  it("names no model when the review needed no model call", async () => {
    const p = budgeted(provider({ inputTokens: 1, outputTokens: 1 }));
    const result = await new ReviewCostEvaluator(spending(p, 0), p).evaluate(
      "diff",
      { evaluators: [] },
      logger,
    );
    expect(result.success && result.data.usdMicros).toBe(0);
    expect(result.success && result.data.llmModel).toBeUndefined();
  });

  it("does not charge one review for spend recorded before it started", async () => {
    const p = budgeted(provider({ inputTokens: 1_000, outputTokens: 1_000 }));
    await p.run(SCOUT, messages);
    const evaluator = new ReviewCostEvaluator(spending(p, 1), p);
    const result = await evaluator.evaluate("diff", { evaluators: [] }, logger);
    expect(result.success && result.data.usdMicros).toBe(1_120);
  });

  it("passes a failure through unchanged", async () => {
    const p = budgeted(provider({ inputTokens: 1, outputTokens: 1 }));
    const failing: Evaluator = {
      evaluate: async () => err(new AppError("boom", "LLM_ERROR", 500)),
    };
    const result = await new ReviewCostEvaluator(failing, p).evaluate(
      "diff",
      { evaluators: [] },
      logger,
    );
    expect(result.success).toBe(false);
  });
});

describe("review.budgetUsd", () => {
  /** Calls `p` until a call is refused, and says how many got through. */
  function spendingUntilRefused(p: BudgetedLlmProvider, calls: number): Evaluator {
    return {
      evaluate: async () => {
        let made = 0;
        for (let i = 0; i < calls; i++) {
          const result = await p.run(SCOUT, messages, { maxOutputTokens: 1_000 });
          if (!result.success) {
            return ok({ score: 0, passed: false, reason: result.error.message, issues: [] });
          }
          made++;
        }
        return ok({ score: 1, passed: true, reason: `${made} calls` });
      },
    };
  }

  it("refuses the call that could carry one review past the policy's budget, and says so", async () => {
    // Scout at 1k in and 1k out costs $0.00112 a call; the estimate is a little
    // higher, so a $0.0025 budget admits two calls and refuses the third.
    const p = budgeted(provider({ inputTokens: 1_000, outputTokens: 1_000 }));
    const result = await new ReviewCostEvaluator(spendingUntilRefused(p, 5), p).evaluate(
      "diff",
      { evaluators: [], review: { budgetUsd: 0.0025 } },
      logger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.passed).toBe(false);
    expect(result.data.reason).toContain(
      "AI review was not run in full: it could pass this project's per-review budget of $0.0025 (review.budgetUsd in .stratum/policy.yaml), with $0.0022 spent on this review so far.",
    );
    expect(result.data.usdMicros).toBe(2_240);
  });

  it("starts each review afresh, and applies no cap when the policy sets none", async () => {
    const p = budgeted(provider({ inputTokens: 1_000, outputTokens: 1_000 }));
    const capped = new ReviewCostEvaluator(spendingUntilRefused(p, 2), p);
    const policy = { evaluators: [], review: { budgetUsd: 0.0025 } };
    // Two calls fit a review; the second review is priced on its own.
    expect((await capped.evaluate("diff", policy, logger)).success).toBe(true);
    const second = await capped.evaluate("diff", policy, logger);
    expect(second.success && second.data.passed).toBe(true);

    const uncapped = await new ReviewCostEvaluator(spendingUntilRefused(p, 5), p).evaluate(
      "diff",
      { evaluators: [] },
      logger,
    );
    expect(uncapped.success && uncapped.data.reason).toBe("5 calls");
  });
});

describe("eval run cost columns", () => {
  it("are null for an evaluator that calls no model", () => {
    expect(evalRunCostColumns({ score: 1, passed: true, reason: "ok" })).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });

  it("sum the token samples and flag an estimate", () => {
    const result: EvalResult = {
      score: 1,
      passed: true,
      reason: "ok",
      costs: [
        { kind: "llm_tokens", quantity: 1_000 },
        { kind: "llm_tokens", quantity: 500, estimated: true },
        { kind: "sandbox_ms", quantity: 9_000 },
      ],
      usdMicros: 1_234.4,
      llmModel: "@cf/zai-org/glm-5.3",
    };
    expect(evalRunCostColumns(result)).toEqual([1_500, 1, 1_234, "@cf/zai-org/glm-5.3"]);
  });

  it("are written and read back with the run", async () => {
    await db
      .prepare(
        "INSERT INTO changes (id, project, project_id, workspace, status) VALUES ('chg_1', '@acme/api', 'proj_1', 'ws', 'open')",
      )
      .run();
    const recorded = await recordEvalRuns(db, logger, "chg_1", [
      {
        evaluatorType: "llm",
        result: {
          score: 1,
          passed: true,
          reason: "fine",
          costs: [{ kind: "llm_tokens", quantity: 7_036 }],
          usdMicros: 2_100,
          llmModel: SCOUT,
        },
      },
      { evaluatorType: "diff", result: { score: 1, passed: true, reason: "ok" } },
    ]);
    expect(recorded.success && recorded.data[0]).toMatchObject({
      llmTokens: 7_036,
      llmTokensEstimated: false,
      usdMicros: 2_100,
    });
    const listed = await listEvalRuns(db, logger, "chg_1");
    expect(listed.success).toBe(true);
    if (!listed.success) return;
    const llm = listed.data.find((run) => run.evaluatorType === "llm");
    const diff = listed.data.find((run) => run.evaluatorType === "diff");
    expect(llm).toMatchObject({
      llmTokens: 7_036,
      llmTokensEstimated: false,
      usdMicros: 2_100,
      llmModel: SCOUT,
    });
    expect(diff?.llmTokens).toBeUndefined();
    expect(diff?.llmModel).toBeUndefined();
    expect(diff?.usdMicros).toBeUndefined();
  });
});

describe("review cost on the change page", () => {
  it("formats a fraction of a cent so it does not read as free", () => {
    expect(formatReviewUsd(2_100)).toBe("$0.0021");
    expect(formatReviewUsd(0)).toBe("$0.00");
    expect(formatReviewUsd(123_000)).toBe("$0.12");
    expect(describeReviewCost({ llmTokens: 7_036, usdMicros: 2_100 })).toBe(
      "7,036 tokens · $0.0021",
    );
    expect(describeReviewCost({ llmTokens: 900, llmTokensEstimated: true })).toBe("~900 tokens");
    expect(describeReviewCost({})).toBeNull();
  });

  it("shows tokens and dollars under the review, and the total under resource usage", () => {
    const run = (id: string, roundId: string, usdMicros?: number) => ({
      id,
      evaluatorType: "llm",
      score: 1,
      passed: true,
      reason: "No issues.",
      ranAt: roundId.slice(0, 24),
      roundId,
      llmTokens: 7_036,
      ...(usdMicros !== undefined ? { usdMicros } : {}),
    });
    const html = renderToString(
      <ChangeDetailPage
        change={{
          id: "chg_1",
          project: "@acme/api",
          workspace: "ws",
          createdAt: "2026-12-06T15:00:00.000Z",
          status: "accepted",
        }}
        evalRuns={[
          run("evl_old", "2026-12-06T15:00:00.000Z#a", 1_000),
          run("evl_new", "2026-12-06T16:00:00.000Z#b", 2_100),
        ]}
        provenance={null}
        user={null}
        canReview
      />,
    );
    expect(html).toContain('<p class="eval-cost">7,036 tokens · $0.0021</p>');
    // Both rounds were paid for, so both count toward the change's total.
    expect(html).toContain("$0.0031 for AI review across 2 reviews");

    // A reader of a public project (no write access) sees the verdicts, not
    // what they cost.
    const readerHtml = renderToString(
      <ChangeDetailPage
        change={{
          id: "chg_1",
          project: "@acme/api",
          workspace: "ws",
          createdAt: "2026-12-06T15:00:00.000Z",
          status: "accepted",
        }}
        evalRuns={[
          run("evl_old", "2026-12-06T15:00:00.000Z#a", 1_000),
          run("evl_new", "2026-12-06T16:00:00.000Z#b", 2_100),
        ]}
        costs={[{ kind: "llm_tokens", total: 7_036, estimated: false }]}
        provenance={null}
        user={null}
      />,
    );
    expect(readerHtml).toContain("No issues.");
    expect(readerHtml).not.toContain("eval-cost");
    expect(readerHtml).not.toContain("$0.00");
    expect(readerHtml).not.toContain("Resource usage");
  });

  it("shows no price for a review that has none, such as one on the project's own key", () => {
    const html = renderToString(
      <ChangeDetailPage
        change={{
          id: "chg_1",
          project: "@acme/api",
          workspace: "ws",
          createdAt: "2026-12-06T15:00:00.000Z",
          status: "accepted",
        }}
        evalRuns={[
          {
            id: "evl_1",
            evaluatorType: "llm",
            score: 1,
            passed: true,
            reason: "No issues.",
            ranAt: "2026-12-06T16:00:00.000Z",
            llmTokens: 500,
          },
        ]}
        provenance={null}
        user={null}
        canReview
      />,
    );
    expect(html).toContain('<p class="eval-cost">500 tokens</p>');
    expect(html).not.toContain("for AI review");
  });
});

describe("eval suite dollars", () => {
  it("prices every model the budgets price, from the same table", () => {
    expect(MODEL_PRICES[GLM]).toEqual({ input: 1.4, output: 4.4 });
    expect(MODEL_PRICES[SCOUT]).toEqual({ input: 0.27, output: 0.85 });
  });

  it("reports the median review's dollars, the figure the target is set in", () => {
    const score = (inputTokens: number): CaseScore => ({
      name: "c",
      shouldPass: true,
      expected: 0,
      found: 0,
      foundAnywhere: 0,
      reported: 0,
      falsePositives: 0,
      unlisted: 0,
      matched: [],
      pairs: [],
      findings: [],
      inputTokens,
      outputTokens: 0,
      latencyMs: 1,
    });
    const summary = summarize(
      [score(1_000_000), score(2_000_000), score(9_000_000)],
      MODEL_PRICES[SCOUT],
    );
    expect(summary.dollarsPerReviewMedian).toBeCloseTo(0.54);
    expect(summary.dollarsPerReview).toBeCloseTo(1.08);
  });
});

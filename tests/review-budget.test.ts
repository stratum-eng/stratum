/**
 * The operator's dollar budgets for AI review (SI-38), and the SI-53 question
 * they answer: does review spend on an ORG-owned project count?
 *
 * D1 is real SQLite with every migration applied, so the UPSERT, its
 * `RETURNING` and the CHECK are the shipped ones.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BudgetedLlmProvider,
  DEFAULT_ALERT_PERCENT,
  DEFAULT_MONTHLY_USD,
  DEFAULT_PROJECT_DAILY_USD,
  FALLBACK_PRICE,
  type ReviewBudgetConfig,
  type ReviewBudgetSubject,
  announceCrossings,
  checkReviewBudget,
  recordReviewSpend,
  reviewBudgetConfig,
  usdForUsage,
} from "../src/billing/review-budget";
import { LLMEvaluator } from "../src/evaluation/llm-evaluator";
import {
  type LlmProvider,
  LlmProviderResponseError,
  type LlmResponse,
  type Message,
} from "../src/evaluation/llm-provider";
import type { EvalPolicy } from "../src/evaluation/types";
import type { OpsAlertEnv } from "../src/services/ops-alerts";
import { ExternalServiceError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { type Result, err, ok } from "../src/utils/result";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1, makeThrowingD1 } from "./helpers/sqlite-d1";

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
const AT = new Date("2026-12-06T14:00:00.000Z");

/** An org-owned project, the launch cohort's shape and `@stratum/stratum`'s. */
const ORG_PROJECT: ReviewBudgetSubject = {
  projectId: "proj_org",
  namespace: "@acme",
  projectName: "@acme/api",
};
const OTHER_PROJECT: ReviewBudgetSubject = {
  projectId: "proj_other",
  namespace: "@globex",
  projectName: "@globex/web",
};

let db: D1Database;
let env: OpsAlertEnv;

beforeEach(() => {
  vi.clearAllMocks();
  db = makeSqliteD1().db;
  env = { DB: db, STATE: makeFakeKV() } as unknown as OpsAlertEnv;
});

function config(overrides: Partial<ReviewBudgetConfig> = {}): ReviewBudgetConfig {
  return { ...reviewBudgetConfig({}), ...overrides };
}

/** A provider that answers with a passing verdict and reports what it billed. */
function fakeProvider(usage = { inputTokens: 1_000_000, outputTokens: 0 }) {
  const run = vi.fn(
    async (_model: string, _messages: Message[]): Promise<Result<LlmResponse, never>> =>
      ok({
        text: JSON.stringify({ score: 1, passed: true, reason: "Looks fine." }),
        usage,
      }),
  );
  return { run } satisfies LlmProvider;
}

const messages: Message[] = [
  { role: "system", content: "review" },
  { role: "user", content: "diff" },
];

async function spentMicros(scope: string, period: string): Promise<number> {
  const row = await db
    .prepare("SELECT usd_micros FROM review_spend WHERE scope = ? AND period = ?")
    .bind(scope, period)
    .first<{ usd_micros: number }>();
  return row?.usd_micros ?? 0;
}

describe("reviewBudgetConfig", () => {
  it("defaults to the launch numbers when nothing is set", () => {
    expect(reviewBudgetConfig({})).toEqual({
      monthlyUsd: DEFAULT_MONTHLY_USD,
      projectDailyUsd: DEFAULT_PROJECT_DAILY_USD,
      alertRatio: DEFAULT_ALERT_PERCENT / 100,
      exemptNamespaces: [],
    });
    expect(DEFAULT_MONTHLY_USD).toBe(300);
    expect(DEFAULT_PROJECT_DAILY_USD).toBe(2);
    expect(DEFAULT_ALERT_PERCENT).toBe(50);
  });

  it("reads overrides, switches a cap off, and normalizes namespaces", () => {
    expect(
      reviewBudgetConfig({
        REVIEW_BUDGET_MONTHLY_USD: "50.5",
        REVIEW_BUDGET_PROJECT_DAILY_USD: "off",
        REVIEW_BUDGET_ALERT_PERCENT: "75",
        REVIEW_BUDGET_EXEMPT_NAMESPACES: "@Stratum, acme ,,",
      }),
    ).toEqual({
      monthlyUsd: 50.5,
      projectDailyUsd: null,
      alertRatio: 0.75,
      exemptNamespaces: ["stratum", "acme"],
    });
    expect(reviewBudgetConfig({ REVIEW_BUDGET_MONTHLY_USD: "-1" }).monthlyUsd).toBeNull();
  });

  it("keeps the default for a value it cannot read, rather than dropping the cap", () => {
    const parsed = reviewBudgetConfig(
      { REVIEW_BUDGET_MONTHLY_USD: "3OO", REVIEW_BUDGET_ALERT_PERCENT: "250" },
      logger,
    );
    expect(parsed.monthlyUsd).toBe(300);
    expect(parsed.alertRatio).toBe(0.5);
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe("usdForUsage", () => {
  it("prices Workers AI's list rates per million tokens", () => {
    // Llama 4 Scout: $0.27 in, $0.85 out.
    expect(usdForUsage(SCOUT, { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(
      1.12,
    );
  });

  it("prices an unknown model at the dearest rate, so it trips the cap early", () => {
    expect(
      usdForUsage("@cf/someone/new-model", { inputTokens: 1_000_000, outputTokens: 0 }),
    ).toBeCloseTo(FALLBACK_PRICE.inputPerMTok);
  });
});

describe("recordReviewSpend and checkReviewBudget", () => {
  it("counts an org project's review spend toward both its day and the platform month (SI-53)", async () => {
    await recordReviewSpend(db, logger, config(), ORG_PROJECT, 0.25, AT);
    expect(await spentMicros("project:proj_org", "2026-12-06")).toBe(250_000);
    expect(await spentMicros("platform", "2026-12")).toBe(250_000);
  });

  it("refuses a project past its daily budget and leaves other projects alone", async () => {
    await recordReviewSpend(db, logger, config(), ORG_PROJECT, 1.99, AT);
    const refused = await checkReviewBudget(db, logger, config(), ORG_PROJECT, 0.02, AT);
    expect(refused).toMatchObject({ admitted: false, scope: "project" });
    if (refused.admitted) throw new Error("unreachable");
    expect(refused.reason).toContain("$1.99 of $2.00");
    expect(refused.reason).toContain("A person needs to review this change");

    expect(await checkReviewBudget(db, logger, config(), OTHER_PROJECT, 0.02, AT)).toEqual({
      admitted: true,
    });
  });

  it("starts a project's day afresh at 00:00 UTC", async () => {
    await recordReviewSpend(db, logger, config(), ORG_PROJECT, 2, AT);
    const tomorrow = new Date("2026-12-07T00:00:01.000Z");
    expect(await checkReviewBudget(db, logger, config(), ORG_PROJECT, 0.01, tomorrow)).toEqual({
      admitted: true,
    });
  });

  it("refuses every project once the platform month is used up, across projects", async () => {
    const small = config({ monthlyUsd: 1, projectDailyUsd: null });
    await recordReviewSpend(db, logger, small, ORG_PROJECT, 0.6, AT);
    await recordReviewSpend(db, logger, small, OTHER_PROJECT, 0.4, AT);
    const refused = await checkReviewBudget(db, logger, small, ORG_PROJECT, 0.001, AT);
    expect(refused).toMatchObject({ admitted: false, scope: "platform" });
    if (refused.admitted) throw new Error("unreachable");
    expect(refused.reason).toContain("2027-01-01");
  });

  it("exempts the operator's namespaces from the daily cap but still counts them monthly", async () => {
    const own = config({ exemptNamespaces: ["acme"], monthlyUsd: 10 });
    await recordReviewSpend(db, logger, own, ORG_PROJECT, 5, AT);
    expect(await checkReviewBudget(db, logger, own, ORG_PROJECT, 1, AT)).toEqual({
      admitted: true,
    });
    expect(await spentMicros("platform", "2026-12")).toBe(5_000_000);
    expect(await checkReviewBudget(db, logger, own, ORG_PROJECT, 5.01, AT)).toMatchObject({
      admitted: false,
      scope: "platform",
    });
  });

  it("checks nothing for a cap that is switched off", async () => {
    const open = config({ monthlyUsd: null, projectDailyUsd: null });
    await recordReviewSpend(db, logger, open, ORG_PROJECT, 1_000, AT);
    expect(await checkReviewBudget(db, logger, open, ORG_PROJECT, 1, AT)).toEqual({
      admitted: true,
    });
  });

  it("reports the 50% and 100% crossings once each, at the write that crossed", async () => {
    const small = config({ monthlyUsd: 1, projectDailyUsd: 10 });
    expect(await recordReviewSpend(db, logger, small, ORG_PROJECT, 0.4, AT)).toEqual([]);
    expect(await recordReviewSpend(db, logger, small, ORG_PROJECT, 0.2, AT)).toEqual([
      { scope: "platform", period: "2026-12", ratio: 0.5, spentUsd: 0.6, capUsd: 1 },
    ]);
    expect(await recordReviewSpend(db, logger, small, ORG_PROJECT, 0.1, AT)).toEqual([]);
    expect(await recordReviewSpend(db, logger, small, ORG_PROJECT, 0.5, AT)).toEqual([
      { scope: "platform", period: "2026-12", ratio: 1, spentUsd: 1.2, capUsd: 1 },
    ]);
  });

  it("reports a project's daily crossing for a project the cap applies to", async () => {
    const found = await recordReviewSpend(db, logger, config(), ORG_PROJECT, 1.5, AT);
    expect(found).toEqual([
      { scope: "project", period: "2026-12-06", ratio: 0.5, spentUsd: 1.5, capUsd: 2 },
    ]);
  });

  it("fails closed on a database error, so an unreadable ledger cannot lift the cap", async () => {
    const broken = makeThrowingD1();
    const refused = await checkReviewBudget(broken, logger, config(), ORG_PROJECT, 1, AT);
    expect(refused).toMatchObject({ admitted: false });
    if (refused.admitted) throw new Error("unreachable");
    expect(refused.reason).toContain("could not be checked");
    expect(refused.reason).toContain("A person needs to review this change");
    expect(await recordReviewSpend(broken, logger, config(), ORG_PROJECT, 1, AT)).toEqual([]);
    expect(logger.error).toHaveBeenCalledTimes(2);
  });
});

describe("announceCrossings", () => {
  it("raises an operational alert for the platform month and only logs a project's day", async () => {
    await announceCrossings(env, logger, ORG_PROJECT, [
      { scope: "platform", period: "2026-12", ratio: 0.5, spentUsd: 150, capUsd: 300 },
      { scope: "project", period: "2026-12-06", ratio: 0.5, spentUsd: 1, capUsd: 2 },
    ]);
    // `raiseOpsAlert` always logs at error level; with no OPS_ALERT_PROJECT
    // set that log line is the whole alert, which is the self-hosted default.
    expect(logger.error).toHaveBeenCalledWith("Operational alert", undefined, {
      title: "AI review spend reached 50% of the $300.00 monthly budget (2026-12)",
      body: expect.stringContaining("$150.00 of the $300.00"),
    });
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "AI review spend crossed a project's daily budget threshold",
      expect.objectContaining({ event: "review_budget_threshold", scope: "project" }),
    );
  });
});

describe("BudgetedLlmProvider", () => {
  function budgeted(inner: LlmProvider, cfg = config(), subject = ORG_PROJECT) {
    return new BudgetedLlmProvider(inner, { env, logger, config: cfg, subject, now: () => AT });
  }

  it("records what the provider billed, at the model's price", async () => {
    const inner = fakeProvider({ inputTokens: 1_000_000, outputTokens: 0 });
    const result = await budgeted(inner).run(SCOUT, messages);
    expect(result.success).toBe(true);
    expect(await spentMicros("project:proj_org", "2026-12-06")).toBe(270_000);
  });

  it("refuses without calling the model once the budget is used up", async () => {
    await recordReviewSpend(db, logger, config(), ORG_PROJECT, 2, AT);
    const inner = fakeProvider();
    const result = await budgeted(inner).run(SCOUT, messages);
    expect(inner.run).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    if (result.success) throw new Error("unreachable");
    expect(result.error).toBeInstanceOf(LlmProviderResponseError);
    expect(result.error.message).toContain("daily AI review budget is used up");
  });

  it("records a billed failure and nothing for a transport error", async () => {
    const billed: LlmProvider = {
      run: async () =>
        err(
          new LlmProviderResponseError("truncated", undefined, {
            inputTokens: 1_000_000,
            outputTokens: 0,
          }),
        ),
    };
    await budgeted(billed).run(SCOUT, messages);
    expect(await spentMicros("platform", "2026-12")).toBe(270_000);

    const down: LlmProvider = {
      run: async () => err(new ExternalServiceError("LLM", "connection reset")),
    };
    await budgeted(down).run(SCOUT, messages);
    expect(await spentMicros("platform", "2026-12")).toBe(270_000);
  });

  it("estimates a response that reported no token counts rather than recording nothing", async () => {
    const uncounted: LlmProvider = {
      run: async () => ok({ text: "x".repeat(400) }),
    };
    await budgeted(uncounted).run(SCOUT, messages);
    expect(await spentMicros("platform", "2026-12")).toBeGreaterThan(0);
  });

  it("hands the alert to waitUntil when there is one", async () => {
    const waitUntil = vi.fn();
    const provider = new BudgetedLlmProvider(fakeProvider(), {
      env,
      logger,
      config: config({ monthlyUsd: 0.4, projectDailyUsd: null }),
      subject: ORG_PROJECT,
      now: () => AT,
      waitUntil,
    });
    await provider.run(SCOUT, messages);
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });
});

describe("an LLM gate over budget (never a silent pass)", () => {
  const policy: EvalPolicy = {
    evaluators: [{ type: "llm", model: SCOUT }],
    requireAll: true,
  } as EvalPolicy;

  it("fails the gate with a reason that asks for a person", async () => {
    await recordReviewSpend(db, logger, config(), ORG_PROJECT, 2, AT);
    const inner = fakeProvider();
    const evaluator = new LLMEvaluator(
      new BudgetedLlmProvider(inner, {
        env,
        logger,
        config: config(),
        subject: ORG_PROJECT,
        now: () => AT,
      }),
      "platform",
    );

    const result = await evaluator.evaluate("+ const x = 1;\n", policy, logger);
    if (!result.success) throw result.error;
    expect(result.data.passed).toBe(false);
    expect(result.data.score).toBe(0);
    expect(result.data.reason).toContain("AI review budget is used up");
    expect(result.data.reason).toContain("A person needs to review this change");
    expect(result.data.costs ?? []).toEqual([]);
    expect(inner.run).not.toHaveBeenCalled();
  });

  it("runs and passes normally while under budget, and counts the spend", async () => {
    const evaluator = new LLMEvaluator(
      new BudgetedLlmProvider(fakeProvider({ inputTokens: 2_000, outputTokens: 100 }), {
        env,
        logger,
        config: config(),
        subject: ORG_PROJECT,
        now: () => AT,
      }),
      "platform",
    );
    const result = await evaluator.evaluate("+ const x = 1;\n", policy, logger);
    if (!result.success) throw result.error;
    expect(result.data.passed).toBe(true);
    expect(await spentMicros("project:proj_org", "2026-12-06")).toBeGreaterThan(0);
  });
});

/**
 * The operator's dollar budgets for AI review (SI-38), and the SI-53 question
 * they answer: does review spend on an ORG-owned project count?
 *
 * D1 is real SQLite with every migration applied, so the UPSERT, its
 * `RETURNING` and the CHECK are the shipped ones.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  announceCrossings,
  BudgetedLlmProvider,
  checkReviewBudget,
  DEFAULT_ALERT_PERCENT,
  DEFAULT_MONTHLY_USD,
  DEFAULT_PRICE_TABLE,
  DEFAULT_PROJECT_DAILY_USD,
  FALLBACK_PRICE,
  parsePriceTable,
  priceFor,
  type ReviewBudgetConfig,
  type ReviewBudgetSubject,
  recordReviewSpend,
  reviewBudgetConfig,
  usdForUsage,
} from "../src/billing/review-budget";
import { advisoryResult } from "../src/evaluation/advisory";
import { LLMEvaluator } from "../src/evaluation/llm-evaluator";
import {
  type CallTicket,
  type LlmProvider,
  LlmProviderResponseError,
  type LlmResponse,
  type Message,
  type RunOptions,
} from "../src/evaluation/llm-provider";
import type { EvalPolicy } from "../src/evaluation/types";
import type { OpsAlertEnv } from "../src/services/ops-alerts";
import { ExternalServiceError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { err, ok, type Result } from "../src/utils/result";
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
      prices: DEFAULT_PRICE_TABLE,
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
      prices: DEFAULT_PRICE_TABLE,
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

  it("prices prompt-cached input at the model's cached rate (SI-38)", () => {
    // GLM-5.3: $1.40 in, $0.26 cached in. 400k fresh + 600k cached.
    expect(
      usdForUsage("@cf/zai-org/glm-5.3", {
        inputTokens: 1_000_000,
        outputTokens: 0,
        cachedInputTokens: 600_000,
      }),
    ).toBeCloseTo(0.4 * 1.4 + 0.6 * 0.26);
  });

  it("prices GPT-6 Luna at its own list rates, cached input included", () => {
    // $0.10 in, $0.01 cached in, $0.50 out. 400k fresh + 600k cached, 1M out.
    expect(
      usdForUsage("openai/gpt-6-luna", {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cachedInputTokens: 600_000,
      }),
    ).toBeCloseTo(0.4 * 0.1 + 0.6 * 0.01 + 0.5);
  });

  it("prices cached input as ordinary input on a model with no cached rate", () => {
    expect(
      usdForUsage(SCOUT, { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 900_000 }),
    ).toBeCloseTo(0.27);
  });

  it("prices a cached count above the input total as no cache, never as a discount", () => {
    expect(
      usdForUsage("@cf/zai-org/glm-5.3", {
        inputTokens: 100,
        outputTokens: 0,
        cachedInputTokens: 1_000_000,
      }),
    ).toBeCloseTo((100 * 1.4) / 1_000_000);
  });

  it("prices an unknown model at the dearest rate, so it trips the cap early", () => {
    expect(
      usdForUsage("@cf/someone/new-model", { inputTokens: 1_000_000, outputTokens: 0 }),
    ).toBeCloseTo(FALLBACK_PRICE.inputPerMTok);
  });
});

describe("REVIEW_MODEL_PRICES (SI-60)", () => {
  it("replaces a built-in price and adds a model the table lacks", () => {
    const table = parsePriceTable(
      JSON.stringify({
        [SCOUT]: { input: 0.3, output: 0.9 },
        "@cf/new/model": { input: 0.1, output: 0.2 },
      }),
    );
    expect(priceFor(SCOUT, table)).toEqual({ inputPerMTok: 0.3, outputPerMTok: 0.9 });
    expect(priceFor("@cf/new/model", table)).toEqual({ inputPerMTok: 0.1, outputPerMTok: 0.2 });
    // Untouched entries keep their built-in price.
    expect(priceFor("@cf/zai-org/glm-5.3", table)).toEqual({
      inputPerMTok: 1.4,
      outputPerMTok: 4.4,
      cachedInputPerMTok: 0.26,
    });
    expect(usdForUsage(SCOUT, { inputTokens: 1_000_000, outputTokens: 0 }, table)).toBeCloseTo(0.3);
  });

  it("reads an optional cachedInput rate, and drops only an unusable one", () => {
    const table = parsePriceTable(
      JSON.stringify({
        "@cf/a/cached": { input: 1, output: 2, cachedInput: 0.1 },
        "@cf/a/bad": { input: 1, output: 2, cachedInput: "0.1" },
      }),
      logger,
    );
    expect(priceFor("@cf/a/cached", table)).toEqual({
      inputPerMTok: 1,
      outputPerMTok: 2,
      cachedInputPerMTok: 0.1,
    });
    // The entry's own rates still stand; cached input is charged in full.
    expect(priceFor("@cf/a/bad", table)).toEqual({ inputPerMTok: 1, outputPerMTok: 2 });
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("takes the fallback for unlisted models from the * entry", () => {
    const table = parsePriceTable(JSON.stringify({ "*": { input: 9, output: 9 } }));
    expect(priceFor("@cf/unknown/model", table)).toEqual({ inputPerMTok: 9, outputPerMTok: 9 });
  });

  it("keeps the built-in table for JSON that does not parse, and says so", () => {
    expect(parsePriceTable("{not json", logger)).toBe(DEFAULT_PRICE_TABLE);
    expect(parsePriceTable("[1,2]", logger)).toBe(DEFAULT_PRICE_TABLE);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it("skips an entry without two non-negative prices rather than making a model free", () => {
    const table = parsePriceTable(
      JSON.stringify({ [SCOUT]: { input: -1, output: 0.85 }, "@cf/a/b": { input: "1" } }),
      logger,
    );
    expect(priceFor(SCOUT, table)).toEqual(DEFAULT_PRICE_TABLE.models[SCOUT]);
    expect(priceFor("@cf/a/b", table)).toEqual(FALLBACK_PRICE);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it("is what the budgeted provider charges", async () => {
    const prices = parsePriceTable(JSON.stringify({ [SCOUT]: { input: 1, output: 1 } }));
    const provider = new BudgetedLlmProvider(fakeProvider(), {
      env,
      logger,
      config: config({ prices }),
      subject: ORG_PROJECT,
      now: () => AT,
    });
    await provider.run(SCOUT, messages);
    expect(await spentMicros("project:proj_org", "2026-12-06")).toBe(1_000_000);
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

  it("still reports the platform crossing when only the project write fails", async () => {
    const small = config({ monthlyUsd: 1, projectDailyUsd: 10 });
    await recordReviewSpend(db, logger, small, ORG_PROJECT, 0.4, AT);
    // The platform upsert lands; the project one (the second upsert) throws.
    let upserts = 0;
    const flaky = new Proxy(db, {
      get(target, key, receiver) {
        if (key !== "prepare") return Reflect.get(target, key, receiver);
        return (sql: string) => {
          if (sql.startsWith("INSERT INTO review_spend")) {
            upserts += 1;
            if (upserts === 2) throw new Error("D1_ERROR: simulated failure");
          }
          return target.prepare(sql);
        };
      },
    });
    expect(await recordReviewSpend(flaky, logger, small, ORG_PROJECT, 0.2, AT)).toEqual([
      { scope: "platform", period: "2026-12", ratio: 0.5, spentUsd: 0.6, capUsd: 1 },
    ]);
  });

  it("marks an unreadable ledger, so a caller can retry rather than record a refusal", async () => {
    const refused = await checkReviewBudget(makeThrowingD1(), logger, config(), ORG_PROJECT, 1, AT);
    expect(refused).toMatchObject({ admitted: false, unreadable: true });
    await recordReviewSpend(db, logger, config(), ORG_PROJECT, 1.99, AT);
    const capped = await checkReviewBudget(db, logger, config(), ORG_PROJECT, 0.02, AT);
    expect(capped).toMatchObject({ admitted: false });
    expect("unreadable" in capped).toBe(false);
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

  it("counts calls still in flight, so parallel parts cannot both pass a cap only one fits", async () => {
    const slow: LlmProvider = {
      run: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return ok({ text: "{}", usage: { inputTokens: 1, outputTokens: 1 } });
      }),
    };
    const options = { maxOutputTokens: 100_000 };
    const one = usdForUsage(
      SCOUT,
      {
        inputTokens: Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4),
        outputTokens: 100_000,
      },
      config().prices,
    );
    const provider = budgeted(slow, config({ monthlyUsd: one * 1.5, projectDailyUsd: null }));
    const [first, second] = await Promise.all([
      provider.run(SCOUT, messages, options),
      provider.run(SCOUT, messages, options),
    ]);
    expect(first.success).toBe(true);
    expect(second.success).toBe(false);
    expect(slow.run).toHaveBeenCalledTimes(1);
    // Once the first has recorded its (small) spend, a later call fits again.
    expect((await provider.run(SCOUT, messages, options)).success).toBe(true);
  });

  it("passes the evaluator's call options through to the model", async () => {
    const inner = fakeProvider();
    const options = { maxOutputTokens: 3_000, jsonSchema: { type: "object" } };
    await budgeted(inner).run(SCOUT, messages, options);
    expect(inner.run).toHaveBeenCalledWith(SCOUT, messages, options);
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

describe("production price configuration", () => {
  it("parses with every entry usable, so no configured price silently falls back", async () => {
    const { default: toml } = await import("../wrangler.toml?raw");
    const line = toml.split("\n").find((l: string) => l.startsWith("REVIEW_MODEL_PRICES = '"));
    expect(line).toBeDefined();
    const json = (line as string).slice("REVIEW_MODEL_PRICES = '".length, -1);
    const table = parsePriceTable(json, logger);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(table).not.toBe(DEFAULT_PRICE_TABLE);
    expect(priceFor("@cf/meta/llama-4-scout-17b-16e-instruct", table)).toEqual({
      inputPerMTok: 0.27,
      outputPerMTok: 0.85,
    });
    expect(priceFor("@cf/zai-org/glm-5.3", table).cachedInputPerMTok).toBe(0.26);
  });
});

describe("a $0 per-project daily budget (SI-174)", () => {
  const STRATUM_PROJECT: ReviewBudgetSubject = {
    projectId: "proj_stratum",
    namespace: "@stratum",
    projectName: "@stratum/stratum",
  };
  const zeroDaily = () =>
    config({ monthlyUsd: 30, projectDailyUsd: 0, exemptNamespaces: ["stratum"] });

  it("refuses any paid review outside the exempt namespaces, saying why in plain words", async () => {
    const decision = await checkReviewBudget(db, logger, zeroDaily(), ORG_PROJECT, 0.0001, AT);
    expect(decision.admitted).toBe(false);
    if (decision.admitted) return;
    expect(decision.scope).toBe("project");
    expect(decision.reason).toContain("pays for no AI review on this project");
    expect(decision.reason).toContain("own provider key");
    expect(decision.reason).not.toContain("used up");
  });

  it("refuses even a zero-cost estimate", async () => {
    const decision = await checkReviewBudget(db, logger, zeroDaily(), ORG_PROJECT, 0, AT);
    expect(decision.admitted).toBe(false);
  });

  it("still admits the exempt namespace, held only to the monthly budget", async () => {
    const decision = await checkReviewBudget(db, logger, zeroDaily(), STRATUM_PROJECT, 0.05, AT);
    expect(decision.admitted).toBe(true);
  });

  it("never calls the model, and an advisory review still passes the change", async () => {
    const inner = fakeProvider();
    const evaluator = new LLMEvaluator(
      new BudgetedLlmProvider(inner, {
        env,
        logger,
        config: zeroDaily(),
        subject: ORG_PROJECT,
        now: () => AT,
      }),
      "platform",
    );
    const policy = {
      evaluators: [{ type: "llm", model: SCOUT, advisory: true }],
      requireAll: true,
    } as EvalPolicy;
    const result = await evaluator.evaluate("+ const x = 1;\n", policy, logger);
    if (!result.success) throw result.error;
    expect(inner.run).not.toHaveBeenCalled();
    expect(result.data.passed).toBe(false);
    expect(advisoryResult(result.data).passed).toBe(true);
  });
});

describe("deployed review budgets fit the $50 a month running-cost budget (SI-174)", () => {
  async function sectionVars(section: string): Promise<Record<string, string>> {
    const { default: toml } = await import("../wrangler.toml?raw");
    const lines = (toml as string).split("\n");
    const start = lines.indexOf(section);
    expect(start).toBeGreaterThanOrEqual(0);
    const vars: Record<string, string> = {};
    for (const line of lines.slice(start + 1)) {
      if (line.startsWith("[")) break;
      const match = /^(REVIEW_BUDGET_[A-Z_]+) = "([^"]*)"$/.exec(line);
      if (match?.[1] && match[2] !== undefined) vars[match[1]] = match[2];
    }
    return vars;
  }

  it("caps production and staging review at no more than $50 a month together", async () => {
    const production = reviewBudgetConfig(await sectionVars("[env.production.vars]"), logger);
    const staging = reviewBudgetConfig(await sectionVars("[env.staging.vars]"), logger);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(production.monthlyUsd).not.toBeNull();
    expect(staging.monthlyUsd).not.toBeNull();
    expect((production.monthlyUsd ?? 0) + (staging.monthlyUsd ?? 0)).toBeLessThanOrEqual(50);
  });

  it("gives production projects outside @stratum no paid review", async () => {
    const production = reviewBudgetConfig(await sectionVars("[env.production.vars]"), logger);
    expect(production.projectDailyUsd).toBe(0);
    expect(production.exemptNamespaces).toEqual(["stratum"]);
  });
});

/**
 * `db` with each query whose SQL starts with `prefix` held until `hold`
 * resolves for that query's 1-based number, so a test can order a budget read
 * or a spend record against another call.
 */
function holdQueries(
  inner: D1Database,
  prefix: string,
  hold: (query: number) => Promise<void>,
): D1Database {
  let queries = 0;
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop !== "prepare") return Reflect.get(target, prop, receiver);
      return (sql: string) => {
        const stmt = target.prepare(sql);
        if (!sql.startsWith(prefix)) return stmt;
        return {
          bind: (...args: unknown[]) => {
            const bound = stmt.bind(...args);
            return {
              first: async <T>() => {
                queries += 1;
                await hold(queries);
                return bound.first<T>();
              },
            };
          },
        };
      };
    },
  });
}

/** `db` with each budget read (the SELECT `checkReviewBudget` makes) held by `hold`. */
function holdBudgetReads(inner: D1Database, hold: (read: number) => Promise<void>): D1Database {
  return holdQueries(inner, "SELECT usd_micros FROM review_spend", hold);
}

describe("a call whose caller has given up (SI-83)", () => {
  const options = (deadlineAt: number) => ({ maxOutputTokens: 1_000, deadlineAt });

  it("is skipped, not sent, when the deadline passes while it waits on the budget check", async () => {
    let clock = AT.getTime();
    const slowDb = holdBudgetReads(db, async () => {
      clock += 10_000;
    });
    const inner = fakeProvider();
    const provider = new BudgetedLlmProvider(inner, {
      env: { ...env, DB: slowDb },
      logger,
      config: config(),
      subject: ORG_PROJECT,
      now: () => new Date(clock),
    });

    const result = await provider.run(SCOUT, messages, options(AT.getTime() + 5_000));

    expect(inner.run).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(await spentMicros("platform", "2026-12")).toBe(0);
    expect(await spentMicros("project:proj_org", "2026-12-06")).toBe(0);
  });

  it("is skipped without a budget read when the deadline has already passed", async () => {
    const inner = fakeProvider();
    let reads = 0;
    const countingDb = holdBudgetReads(db, async (read) => {
      reads = read;
    });
    const provider = new BudgetedLlmProvider(inner, {
      env: { ...env, DB: countingDb },
      logger,
      config: config(),
      subject: ORG_PROJECT,
      now: () => AT,
    });

    const result = await provider.run(SCOUT, messages, options(AT.getTime()));

    expect(result.success).toBe(false);
    expect(inner.run).not.toHaveBeenCalled();
    expect(reads).toBe(0);
  });

  it("still runs, and records, when it starts before its deadline", async () => {
    const inner = fakeProvider();
    const provider = new BudgetedLlmProvider(inner, {
      env,
      logger,
      config: config(),
      subject: ORG_PROJECT,
      now: () => AT,
    });
    const result = await provider.run(SCOUT, messages, options(AT.getTime() + 1));
    expect(result.success).toBe(true);
    expect(inner.run).toHaveBeenCalledTimes(1);
    expect(await spentMicros("platform", "2026-12")).toBe(270_000);
  });

  it("is never sent when the evaluator times out while the part waits on the budget check", async () => {
    vi.useFakeTimers({ now: AT });
    try {
      // The budget read returns only after the gate's 5s limit has passed.
      const slowDb = holdBudgetReads(
        db,
        () => new Promise((resolve) => setTimeout(resolve, 6_000)),
      );
      const inner = fakeProvider();
      const evaluator = new LLMEvaluator(
        new BudgetedLlmProvider(inner, {
          env: { ...env, DB: slowDb },
          logger,
          config: config(),
          subject: ORG_PROJECT,
        }),
        "platform",
      );
      const pending = evaluator.evaluate(
        "+ const x = 1;\n",
        { evaluators: [{ type: "llm", model: SCOUT, timeoutMs: 5_000 }] } as EvalPolicy,
        logger,
      );

      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pending;
      if (!result.success) throw result.error;
      expect(result.data.passed).toBe(false);
      expect(result.data.reason).toContain("no verdict within 5000ms");

      // The reads (platform month, then project day) finish after the gate
      // gave up: the part is dropped, unbilled.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(inner.run).not.toHaveBeenCalled();
      expect(await spentMicros("platform", "2026-12")).toBe(0);
      // Nor is it charged as tokens (SI-115): it was known not to be sent.
      expect(result.data.costs ?? []).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the call ticket (SI-115)", () => {
  it("marks a call sent just before the model is called", async () => {
    const ticket: CallTicket = { state: "unknown" };
    let seen: CallTicket["state"] | undefined;
    const inner = {
      run: vi.fn(async () => {
        seen = ticket.state;
        return ok({ text: "{}", usage: { inputTokens: 10, outputTokens: 10 } });
      }),
    } satisfies LlmProvider;
    const provider = new BudgetedLlmProvider(inner, {
      env,
      logger,
      config: config(),
      subject: ORG_PROJECT,
      now: () => AT,
    });

    const result = await provider.run(SCOUT, messages, { ticket });

    expect(result.success).toBe(true);
    expect(seen).toBe("sent");
    expect(ticket.state).toBe("sent");
  });

  it("never sends a call its caller marked skipped while it waited", async () => {
    const ticket: CallTicket = { state: "unknown" };
    const slowDb = holdBudgetReads(db, async (read) => {
      // The caller gives up during the first budget read. The clock never
      // moves, so only the ticket can stop the call.
      if (read === 1) {
        expect(ticket.state).toBe("waiting");
        ticket.state = "skipped";
      }
    });
    const inner = fakeProvider();
    const provider = new BudgetedLlmProvider(inner, {
      env: { ...env, DB: slowDb },
      logger,
      config: config(),
      subject: ORG_PROJECT,
      now: () => AT,
    });

    const result = await provider.run(SCOUT, messages, { ticket });

    expect(result.success).toBe(false);
    expect(inner.run).not.toHaveBeenCalled();
    expect(ticket.state).toBe("skipped");
    expect(await spentMicros("platform", "2026-12")).toBe(0);
  });

  it("never sends a call its caller marked skipped before handing it over", async () => {
    const ticket: CallTicket = { state: "skipped" };
    const inner = fakeProvider();
    const provider = new BudgetedLlmProvider(inner, {
      env,
      logger,
      config: config(),
      subject: ORG_PROJECT,
      now: () => AT,
    });

    const result = await provider.run(SCOUT, messages, { ticket });

    expect(result.success).toBe(false);
    expect(inner.run).not.toHaveBeenCalled();
    expect(ticket.state).toBe("skipped");
  });

  it("charges nothing for a part its wrapper dropped before the evaluator gave up", async () => {
    vi.useFakeTimers({ now: AT });
    try {
      // A wrapper that drops the call at once but answers only after the
      // evaluator's 5s limit: the evaluator sees a timeout with the ticket
      // already skipped, and must not charge the estimate.
      const lateWrapper = {
        run: vi.fn(async (_model: string, _messages: Message[], options?: RunOptions) => {
          if (options?.ticket) options.ticket.state = "skipped";
          await new Promise((resolve) => setTimeout(resolve, 6_000));
          return err(new LlmProviderResponseError("not sent"));
        }),
      } satisfies LlmProvider;
      const pending = new LLMEvaluator(lateWrapper, "platform").evaluate(
        "+ const x = 1;\n",
        { evaluators: [{ type: "llm", model: SCOUT, timeoutMs: 5_000 }] } as EvalPolicy,
        logger,
      );
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pending;
      if (!result.success) throw result.error;
      expect(result.data.reason).toContain("no verdict within 5000ms");
      expect(result.data.costs ?? []).toEqual([]);
      await vi.advanceTimersByTimeAsync(5_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks a call it skips for a passed deadline as skipped", async () => {
    const ticket: CallTicket = { state: "unknown" };
    const inner = fakeProvider();
    const provider = new BudgetedLlmProvider(inner, {
      env,
      logger,
      config: config(),
      subject: ORG_PROJECT,
      now: () => AT,
    });

    await provider.run(SCOUT, messages, { deadlineAt: AT.getTime(), ticket });

    expect(inner.run).not.toHaveBeenCalled();
    expect(ticket.state).toBe("skipped");
  });
});

describe("parallel parts near a cap (SI-88)", () => {
  const options = { maxOutputTokens: 100_000 };
  const inputTokens = Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4);
  /** What one call is admitted at. */
  const estimate = usdForUsage(SCOUT, { inputTokens, outputTokens: 100_000 }, config().prices);
  /** A model that bills half its output budget, after `delayMs`. */
  function halfBilling(delayMs: number) {
    return {
      run: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return ok({ text: "{}", usage: { inputTokens, outputTokens: 50_000 } });
      }),
    } satisfies LlmProvider;
  }

  it("admits both when one records its spend during the other's budget read", async () => {
    // The second budget read runs only after the first part has answered and
    // tried to record. Counting that part both as recorded and as in flight
    // would put the second at 2.5 estimates, past a cap of 2.02.
    const slowDb = holdBudgetReads(db, async (read) => {
      if (read === 2) await new Promise((resolve) => setTimeout(resolve, 30));
    });
    const inner = halfBilling(5);
    const provider = new BudgetedLlmProvider(inner, {
      env: { ...env, DB: slowDb },
      logger,
      config: config({ monthlyUsd: estimate * 2.02, projectDailyUsd: null }),
      subject: ORG_PROJECT,
      now: () => AT,
    });

    const [first, second] = await Promise.all([
      provider.run(SCOUT, messages, options),
      provider.run(SCOUT, messages, options),
    ]);

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(inner.run).toHaveBeenCalledTimes(2);
  });

  it("admits a part under the per-review cap while its sibling is recording", async () => {
    let recordStarted = () => {};
    const started = new Promise<void>((resolve) => {
      recordStarted = resolve;
    });
    let releaseRecord = () => {};
    const released = new Promise<void>((resolve) => {
      releaseRecord = resolve;
    });
    // Hold the first part's spend write, so the second starts while the first
    // has been charged to the review but not yet written to the ledger.
    const slowDb = holdQueries(db, "INSERT INTO review_spend", async (write) => {
      if (write === 1) {
        recordStarted();
        await released;
      }
    });
    const inner = halfBilling(0);
    const provider = new BudgetedLlmProvider(inner, {
      env: { ...env, DB: slowDb },
      logger,
      config: config({ monthlyUsd: null, projectDailyUsd: null }),
      subject: ORG_PROJECT,
      now: () => AT,
    });
    provider.startReview(estimate * 2.02);

    const first = provider.run(SCOUT, messages, options);
    await started;
    const second = provider.run(SCOUT, messages, options);
    releaseRecord();

    expect((await first).success).toBe(true);
    expect((await second).success).toBe(true);
    expect(inner.run).toHaveBeenCalledTimes(2);
  });

  it("still refuses the second part when both together would pass the cap", async () => {
    const inner = halfBilling(5);
    const provider = new BudgetedLlmProvider(inner, {
      env,
      logger,
      config: config({ monthlyUsd: estimate * 1.4, projectDailyUsd: null }),
      subject: ORG_PROJECT,
      now: () => AT,
    });
    const [first, second] = await Promise.all([
      provider.run(SCOUT, messages, options),
      provider.run(SCOUT, messages, options),
    ]);
    expect(first.success).toBe(true);
    expect(second.success).toBe(false);
    expect(inner.run).toHaveBeenCalledTimes(1);
  });
});

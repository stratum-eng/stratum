/**
 * Dollar budgets for platform-paid AI review (SI-38, SI-53).
 *
 * The token meter (`llm_tokens_month`, `enforcement.ts`) is an allowance that
 * follows a person and binds only when a billing service is configured. These
 * budgets are something else: the OPERATOR's ceiling on its own Workers AI
 * bill, which holds on every instance whether or not anyone is billed. Two caps:
 *
 * - **Platform, per UTC month.** Every platform-paid review on the instance
 *   counts, whoever owns the project.
 * - **Project, per UTC day.** Caps one project's share, so a single busy or
 *   hostile project cannot spend the month. Namespaces the operator lists as
 *   its own (`REVIEW_BUDGET_EXEMPT_NAMESPACES`) skip this cap and still count
 *   toward the month.
 *
 * Spend on a project's own provider key (BYOK) is never counted: that is the
 * project's bill, not the operator's. Only the Workers AI path is wrapped.
 *
 * ## Refusing visibly
 *
 * A review whose budget is used up must never pass silently. The refusal is an
 * {@link LlmProviderResponseError}, which the LLM evaluator turns into a FAILING
 * verdict whose reason is the message below, so the change reads `needs
 * changes` and says a person has to review it. The message is a constant this
 * file builds from numbers, never anything a provider sent, as that class
 * requires.
 *
 * ## Check, then record
 *
 * The check reads both totals and refuses a call whose estimate would carry
 * either past its cap; the record adds the actual cost afterwards with a single
 * UPSERT per scope. There is no reservation, so reviews running at the same
 * moment can each pass the check and together overshoot a cap by what they
 * cost — a few cents at today's prices. A reservation would need the Durable
 * Object meter, which is the billing service's, and these caps must hold
 * without it.
 */
import { AGENT_MODEL_PRICES } from "../evaluation/agent-review";
import type {
  LlmProvider,
  LlmResponse,
  LlmUsage,
  Message,
  RunOptions,
} from "../evaluation/llm-provider";
import { LlmProviderResponseError } from "../evaluation/llm-provider";
import type { EvalPolicy, EvalResult, EvaluationContext, Evaluator } from "../evaluation/types";
import { type OpsAlertEnv, raiseOpsAlert } from "../services/ops-alerts";
import type { Env } from "../types";
import type { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";

/** Decided Dec 6, 2026 for the launch cohort. Override per environment. */
export const DEFAULT_MONTHLY_USD = 300;
export const DEFAULT_PROJECT_DAILY_USD = 2;
export const DEFAULT_ALERT_PERCENT = 50;

/**
 * Upper bound on one review call's answer, matching the evaluator's own
 * `MAX_OUTPUT_TOKENS`. The check prices a call before it is made, so it needs
 * the most the answer could cost.
 */
const MAX_OUTPUT_TOKENS = 1_000;

const MICROS_PER_USD = 1_000_000;

/** Workers AI list prices in dollars per million tokens. */
export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  /** The rate for input served from the prompt cache, where the model has
   * one. Absent, cached input is priced as ordinary input. */
  cachedInputPerMTok?: number;
}

/**
 * The built-in price table: Workers AI list prices, from
 * developers.cloudflare.com/workers-ai/platform/pricing (read Dec 6, 2026).
 * Only the starting point. An operator's `REVIEW_MODEL_PRICES` replaces any
 * entry here and adds models this table lacks (SI-60), so a price change or a
 * new model is a configuration change, not a release. A cached-input rate is
 * listed only where Cloudflare publishes one; elsewhere cached input is
 * counted at the full input price, which over-states spend, the safe
 * direction for a cap.
 */
export const DEFAULT_MODEL_PRICES: Readonly<Record<string, ModelPrice>> = Object.freeze({
  "@cf/meta/llama-4-scout-17b-16e-instruct": { inputPerMTok: 0.27, outputPerMTok: 0.85 },
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": { inputPerMTok: 0.293, outputPerMTok: 2.253 },
  "@cf/meta/llama-3.1-8b-instruct": { inputPerMTok: 0.282, outputPerMTok: 0.827 },
  "@cf/openai/gpt-oss-120b": { inputPerMTok: 0.35, outputPerMTok: 0.75 },
  "@cf/openai/gpt-oss-20b": { inputPerMTok: 0.2, outputPerMTok: 0.3 },
  "@cf/qwen/qwen2.5-coder-32b-instruct": { inputPerMTok: 0.66, outputPerMTok: 1.0 },
  "@cf/qwen/qwen3.8-27b": { inputPerMTok: 0.45, outputPerMTok: 3.2 },
  "@cf/zai-org/glm-4.7-flash": { inputPerMTok: 0.06, outputPerMTok: 0.4 },
  "@cf/zai-org/glm-5.2": { inputPerMTok: 1.4, outputPerMTok: 4.4, cachedInputPerMTok: 0.26 },
  "@cf/zai-org/glm-5.3": { inputPerMTok: 1.4, outputPerMTok: 4.4, cachedInputPerMTok: 0.26 },
  "@cf/zai-org/glm-5.3-flash": { inputPerMTok: 0.15, outputPerMTok: 0.5, cachedInputPerMTok: 0.03 },
  "@cf/deepseek-ai/deepseek-v4-pro-0813": {
    inputPerMTok: 1.32,
    outputPerMTok: 3.96,
    cachedInputPerMTok: 0.044,
  },
  "@cf/deepseek-ai/deepseek-v4.1-flash-1017": { inputPerMTok: 0.3, outputPerMTok: 1.2 },
  "@cf/moonshotai/kimi-k2.7-code": {
    inputPerMTok: 0.95,
    outputPerMTok: 4.0,
    cachedInputPerMTok: 0.19,
  },
  // A third-party model through AI Gateway's Unified Billing (SI-33), at the
  // rates on Cloudflare's model page (Dec 6, 2026): the review eval's pick
  // for the reviewer, so the caps count it at its own price, not the fallback.
  "openai/gpt-5.6-luna": { inputPerMTok: 0.2, outputPerMTok: 1.2 },
  // GPT-6 Luna, the newest Luna, at OpenAI's list price (Dec 22, 2026):
  // half of 5.6 Luna's input rate and under half its output rate, with a
  // cached-input rate of its own.
  "openai/gpt-6-luna": { inputPerMTok: 0.1, outputPerMTok: 0.5, cachedInputPerMTok: 0.01 },
  // The agent reviewer's models (SI-105), through the same Unified Billing.
  ...AGENT_MODEL_PRICES,
});

/**
 * The built-in price for a model no table lists. Set at the dearest listed
 * model's rates, so a policy that names a new or unknown model is over-counted
 * and trips the cap early rather than spending past it unnoticed. The `*`
 * entry of `REVIEW_MODEL_PRICES` replaces it.
 */
export const FALLBACK_PRICE: ModelPrice = Object.freeze({ inputPerMTok: 1.4, outputPerMTok: 4.4 });

/** The prices in force: the built-in table with the operator's entries over it. */
export interface PriceTable {
  models: Readonly<Record<string, ModelPrice>>;
  fallback: ModelPrice;
}

export const DEFAULT_PRICE_TABLE: PriceTable = Object.freeze({
  models: DEFAULT_MODEL_PRICES,
  fallback: FALLBACK_PRICE,
});

function isRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * The price table from `REVIEW_MODEL_PRICES`, a JSON object of model id to
 * `{"input": <$ per M tokens>, "output": <$ per M tokens>}`, with `*` for any
 * model not listed. Entries replace the built-in ones one model at a time.
 *
 * An entry that is not two non-negative numbers is skipped and logged, and
 * JSON that does not parse leaves the built-in table whole: a typo in a price
 * must not make every review free.
 */
export function parsePriceTable(raw: string | undefined, logger?: Logger): PriceTable {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_PRICE_TABLE;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    logger?.warn("REVIEW_MODEL_PRICES is not valid JSON; using the built-in prices");
    return DEFAULT_PRICE_TABLE;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    logger?.warn("REVIEW_MODEL_PRICES is not a JSON object; using the built-in prices");
    return DEFAULT_PRICE_TABLE;
  }
  const models: Record<string, ModelPrice> = { ...DEFAULT_MODEL_PRICES };
  let fallback = FALLBACK_PRICE;
  for (const [model, entry] of Object.entries(parsed as Record<string, unknown>)) {
    const rates = entry as { input?: unknown; output?: unknown; cachedInput?: unknown } | null;
    if (!rates || typeof rates !== "object" || !isRate(rates.input) || !isRate(rates.output)) {
      logger?.warn("REVIEW_MODEL_PRICES entry skipped: needs numeric input and output", {
        model,
      });
      continue;
    }
    // An unusable cached rate drops that rate alone. The entry's input and
    // output rates still stand, so cached input is charged at the full input
    // price (an over-count) rather than the whole entry falling back to an
    // older, possibly lower, built-in price.
    const cachedOk = rates.cachedInput !== undefined && isRate(rates.cachedInput);
    if (rates.cachedInput !== undefined && !cachedOk) {
      logger?.warn("REVIEW_MODEL_PRICES cachedInput ignored: must be a non-negative number", {
        model,
      });
    }
    const price: ModelPrice = {
      inputPerMTok: rates.input,
      outputPerMTok: rates.output,
      ...(cachedOk ? { cachedInputPerMTok: rates.cachedInput as number } : {}),
    };
    if (model === "*") fallback = price;
    else models[model] = price;
  }
  return { models, fallback };
}

export function priceFor(model: string, table: PriceTable = DEFAULT_PRICE_TABLE): ModelPrice {
  return table.models[model] ?? table.fallback;
}

/** Dollars for one call's token counts at the model's configured price. */
export function usdForUsage(
  model: string,
  usage: LlmUsage,
  table: PriceTable = DEFAULT_PRICE_TABLE,
): number {
  const price = priceFor(model, table);
  // A cached count larger than the input is malformed. Counting it as no
  // cache at all prices the whole input at the full rate: an over-count, the
  // safe direction for a cap. Clamping it would grant the biggest discount.
  const reported = usage.cachedInputTokens ?? 0;
  const cached = reported <= usage.inputTokens ? reported : 0;
  const cachedRate = price.cachedInputPerMTok ?? price.inputPerMTok;
  return (
    ((usage.inputTokens - cached) * price.inputPerMTok +
      cached * cachedRate +
      usage.outputTokens * price.outputPerMTok) /
    MICROS_PER_USD
  );
}

/** The budgets in force. A `null` cap is switched off. */
export interface ReviewBudgetConfig {
  monthlyUsd: number | null;
  projectDailyUsd: number | null;
  /** Fraction of a cap whose crossing raises an alert, in (0, 1]. */
  alertRatio: number;
  /** Namespaces, without `@` and lower-cased, that skip the per-project daily cap. */
  exemptNamespaces: readonly string[];
  /** What each model costs, built-in prices overridden by `REVIEW_MODEL_PRICES`. */
  prices: PriceTable;
}

type BudgetEnv = Pick<
  Env,
  | "REVIEW_BUDGET_MONTHLY_USD"
  | "REVIEW_BUDGET_PROJECT_DAILY_USD"
  | "REVIEW_BUDGET_ALERT_PERCENT"
  | "REVIEW_BUDGET_EXEMPT_NAMESPACES"
  | "REVIEW_MODEL_PRICES"
>;

/**
 * A cap from its variable: unset or blank is the default, `off` or any
 * negative number switches it off, and anything unreadable keeps the default
 * and says so — a typo must not silently remove the operator's ceiling.
 */
function parseCap(raw: string | undefined, fallback: number, name: string, logger?: Logger) {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  if (trimmed.toLowerCase() === "off") return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    logger?.warn("Review budget setting is not a number; using the default", {
      setting: name,
      fallback,
    });
    return fallback;
  }
  return value < 0 ? null : value;
}

export function normalizeNamespace(namespace: string): string {
  return namespace.trim().replace(/^@/, "").toLowerCase();
}

export function reviewBudgetConfig(env: Partial<BudgetEnv>, logger?: Logger): ReviewBudgetConfig {
  const percent = parseCap(
    env.REVIEW_BUDGET_ALERT_PERCENT,
    DEFAULT_ALERT_PERCENT,
    "REVIEW_BUDGET_ALERT_PERCENT",
    logger,
  );
  const alertRatio =
    percent !== null && percent > 0 && percent <= 100 ? percent / 100 : DEFAULT_ALERT_PERCENT / 100;
  return {
    monthlyUsd: parseCap(
      env.REVIEW_BUDGET_MONTHLY_USD,
      DEFAULT_MONTHLY_USD,
      "REVIEW_BUDGET_MONTHLY_USD",
      logger,
    ),
    projectDailyUsd: parseCap(
      env.REVIEW_BUDGET_PROJECT_DAILY_USD,
      DEFAULT_PROJECT_DAILY_USD,
      "REVIEW_BUDGET_PROJECT_DAILY_USD",
      logger,
    ),
    alertRatio,
    exemptNamespaces: (env.REVIEW_BUDGET_EXEMPT_NAMESPACES ?? "")
      .split(",")
      .map(normalizeNamespace)
      .filter((ns) => ns.length > 0),
    prices: parsePriceTable(env.REVIEW_MODEL_PRICES, logger),
  };
}

export const PLATFORM_SCOPE = "platform";

export function projectScope(projectId: string): string {
  return `project:${projectId}`;
}

/** UTC month, `YYYY-MM`. */
export function monthPeriod(at: Date): string {
  return at.toISOString().slice(0, 7);
}

/** UTC day, `YYYY-MM-DD`. */
export function dayPeriod(at: Date): string {
  return at.toISOString().slice(0, 10);
}

function firstOfNextMonth(at: Date): string {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1))
    .toISOString()
    .slice(0, 10);
}

export function formatUsd(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

/** Dollars for a per-review budget, where a fraction of a cent must not read as $0.00. */
export function formatReviewBudgetUsd(usd: number): string {
  return `$${usd > 0 && usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;
}

/** What one project's review is measured against. */
export interface ReviewBudgetSubject {
  projectId: string;
  namespace: string;
  /** For log lines and alert bodies only. */
  projectName: string;
}

export type BudgetDecision =
  | { admitted: true }
  | {
      admitted: false;
      scope: "platform" | "project";
      reason: string;
      /** The ledger could not be read: a refusal to retry, not a cap that was reached. */
      unreadable?: true;
    };

async function readSpendMicros(db: D1Database, scope: string, period: string): Promise<number> {
  const row = await db
    .prepare("SELECT usd_micros FROM review_spend WHERE scope = ? AND period = ?")
    .bind(scope, period)
    .first<{ usd_micros: number }>();
  return row && Number.isFinite(row.usd_micros) ? row.usd_micros : 0;
}

function dailyCapApplies(config: ReviewBudgetConfig, subject: ReviewBudgetSubject): boolean {
  return (
    config.projectDailyUsd !== null &&
    !config.exemptNamespaces.includes(normalizeNamespace(subject.namespace))
  );
}

/**
 * How this instance pays for a project's AI review, as the project setup card
 * says it (SI-449): with no daily cap for the project, up to a daily amount,
 * or not at all, so the project needs its own provider key. Read from the
 * same settings {@link checkReviewBudget} enforces. The monthly cap is the
 * whole instance's ceiling and is not part of the answer.
 */
export function reviewFundingFor(
  env: Partial<BudgetEnv>,
  namespace: string,
  logger?: Logger,
): { kind: "included" } | { kind: "daily_budget"; usd: number } | { kind: "own_key" } {
  const config = reviewBudgetConfig(env, logger);
  const subject = { projectId: "", namespace, projectName: "" };
  if (!dailyCapApplies(config, subject) || config.projectDailyUsd === null) {
    return { kind: "included" };
  }
  return config.projectDailyUsd > 0
    ? { kind: "daily_budget", usd: config.projectDailyUsd }
    : { kind: "own_key" };
}

/**
 * Whether a review call estimated at `estimateUsd` may run.
 *
 * Fails CLOSED on a database error: a cap that admits whatever it cannot read
 * is no ceiling at all, and the moment the ledger is unreadable is the moment
 * nothing would count the spend either. The refusal is a failing verdict that
 * says to re-run, never a pass, so a transient error costs a re-evaluation.
 */
export async function checkReviewBudget(
  db: D1Database,
  logger: Logger,
  config: ReviewBudgetConfig,
  subject: ReviewBudgetSubject,
  estimateUsd: number,
  at: Date = new Date(),
): Promise<BudgetDecision> {
  const estimate = Math.max(0, Math.round(estimateUsd * MICROS_PER_USD));
  try {
    if (config.monthlyUsd !== null) {
      const cap = Math.round(config.monthlyUsd * MICROS_PER_USD);
      const spent = await readSpendMicros(db, PLATFORM_SCOPE, monthPeriod(at));
      if (spent + estimate > cap) {
        logger.warn("AI review refused: platform monthly budget used up", {
          project: subject.projectName,
          spentUsd: spent / MICROS_PER_USD,
          capUsd: config.monthlyUsd,
        });
        return {
          admitted: false,
          scope: "platform",
          reason: `AI review was not run: this instance's AI review budget for ${monthPeriod(at)} is used up (${formatUsd(spent / MICROS_PER_USD)} of ${formatUsd(config.monthlyUsd)}). A person needs to review this change. The budget resets on ${firstOfNextMonth(at)} (UTC); re-run the evaluation then, or use your own provider key.`,
        };
      }
    }
    if (dailyCapApplies(config, subject) && config.projectDailyUsd !== null) {
      const cap = Math.round(config.projectDailyUsd * MICROS_PER_USD);
      // A $0 budget pays for nothing, whatever the estimate (even a zero one).
      if (cap === 0) {
        logger.info("AI review refused: this instance pays for no review on the project", {
          project: subject.projectName,
        });
        return {
          admitted: false,
          scope: "project",
          reason:
            "AI review was not run: this instance pays for no AI review on this project (its per-project daily budget is $0). A person needs to review this change, or the project can add its own provider key.",
        };
      }
      const spent = await readSpendMicros(db, projectScope(subject.projectId), dayPeriod(at));
      if (spent + estimate > cap) {
        logger.warn("AI review refused: project daily budget used up", {
          project: subject.projectName,
          spentUsd: spent / MICROS_PER_USD,
          capUsd: config.projectDailyUsd,
        });
        return {
          admitted: false,
          scope: "project",
          reason: `AI review was not run: this project's daily AI review budget is used up (${formatUsd(spent / MICROS_PER_USD)} of ${formatUsd(config.projectDailyUsd)} today). A person needs to review this change. The budget resets at 00:00 UTC; re-run the evaluation then, or use your own provider key.`,
        };
      }
    }
    return { admitted: true };
  } catch (error) {
    logger.error(
      "Review budget could not be read; refusing the review",
      error instanceof Error ? error : new Error(String(error)),
      { project: subject.projectName },
    );
    return {
      admitted: false,
      scope: "platform",
      unreadable: true,
      reason:
        "AI review was not run: the AI review budget could not be checked just now. A person needs to review this change, or re-run the evaluation to try again.",
    };
  }
}

/** A cap a recording carried past a threshold. */
export interface BudgetCrossing {
  scope: "platform" | "project";
  period: string;
  /** The threshold crossed, as a fraction of the cap (the alert ratio, or 1). */
  ratio: number;
  spentUsd: number;
  capUsd: number;
}

async function addSpend(
  db: D1Database,
  scope: string,
  period: string,
  micros: number,
  updatedAt: string,
): Promise<number | null> {
  const row = await db
    .prepare(
      "INSERT INTO review_spend (scope, period, usd_micros, updated_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(scope, period) DO UPDATE SET " +
        "usd_micros = usd_micros + excluded.usd_micros, updated_at = excluded.updated_at " +
        "RETURNING usd_micros",
    )
    .bind(scope, period, micros, updatedAt)
    .first<{ usd_micros: number }>();
  return row && Number.isFinite(row.usd_micros) ? row.usd_micros : null;
}

/**
 * The thresholds the total crossed going from `before` to `after`. Edge
 * triggered from the UPSERT's own `RETURNING`, so of several concurrent
 * recordings exactly one sees each crossing.
 */
function crossings(
  scope: "platform" | "project",
  period: string,
  capUsd: number | null,
  ratios: readonly number[],
  before: number,
  after: number,
): BudgetCrossing[] {
  if (capUsd === null || capUsd <= 0) return [];
  const cap = capUsd * MICROS_PER_USD;
  return ratios
    .filter((ratio) => before < cap * ratio && after >= cap * ratio)
    .map((ratio) => ({ scope, period, ratio, spentUsd: after / MICROS_PER_USD, capUsd }));
}

/**
 * Add one call's actual cost to the platform month and the project's day, and
 * report every threshold that addition crossed. Best-effort: a database error
 * is logged and the review's verdict stands.
 */
export async function recordReviewSpend(
  db: D1Database,
  logger: Logger,
  config: ReviewBudgetConfig,
  subject: ReviewBudgetSubject,
  usd: number,
  at: Date = new Date(),
): Promise<BudgetCrossing[]> {
  if (!Number.isFinite(usd) || usd <= 0) return [];
  const micros = spendMicros(usd);
  const updatedAt = at.toISOString();
  // Each total that was written is kept, so a failed project write still
  // reports the platform crossing the platform write made (a later write
  // starts above the threshold and could not report it again).
  let platformTotal: number | null = null;
  try {
    platformTotal = await addSpend(db, PLATFORM_SCOPE, monthPeriod(at), micros, updatedAt);
    const projectTotal = await addSpend(
      db,
      projectScope(subject.projectId),
      dayPeriod(at),
      micros,
      updatedAt,
    );
    return spendCrossings(config, subject, micros, platformTotal, projectTotal, at);
  } catch (error) {
    logger.error(
      "Review spend could not be recorded",
      error instanceof Error ? error : new Error(String(error)),
      { project: subject.projectName, usd },
    );
    return platformTotal === null
      ? []
      : spendCrossings(config, subject, micros, platformTotal, null, at);
  }
}

/** At least one micro-dollar: a call is never free, and rounding a tiny call to zero would let a flood of them go uncounted. */
function spendMicros(usd: number): number {
  return Math.max(1, Math.round(usd * MICROS_PER_USD));
}

/**
 * The thresholds a recorded spend crossed, from the totals its upserts
 * returned (null when one did not run).
 */
export function spendCrossings(
  config: ReviewBudgetConfig,
  subject: ReviewBudgetSubject,
  micros: number,
  platformTotal: number | null,
  projectTotal: number | null,
  at: Date,
): BudgetCrossing[] {
  const ratios = config.alertRatio < 1 ? [config.alertRatio, 1] : [1];
  const found: BudgetCrossing[] = [];
  if (platformTotal !== null) {
    found.push(
      ...crossings(
        "platform",
        monthPeriod(at),
        config.monthlyUsd,
        ratios,
        platformTotal - micros,
        platformTotal,
      ),
    );
  }
  if (projectTotal !== null && dailyCapApplies(config, subject)) {
    found.push(
      ...crossings(
        "project",
        dayPeriod(at),
        config.projectDailyUsd,
        ratios,
        projectTotal - micros,
        projectTotal,
      ),
    );
  }
  return found;
}

/**
 * The two spend upserts (the platform's month, the project's day) for a cost
 * that must be recorded in the same D1 batch as the write that earned it.
 * Each runs only when `guard`, an SQL condition with its binds, holds inside
 * that batch, so a write that changed nothing records nothing. Each returns
 * its new total as `usd_micros`, or no row when the guard did not hold.
 * Null for a zero or invalid cost: nothing to record.
 */
export function guardedSpendStatements(
  db: D1Database,
  subject: Pick<ReviewBudgetSubject, "projectId">,
  usd: number,
  at: Date,
  guard: { sql: string; binds: unknown[] },
): { micros: number; platform: D1PreparedStatement; project: D1PreparedStatement } | null {
  if (!Number.isFinite(usd) || usd <= 0) return null;
  const micros = spendMicros(usd);
  const updatedAt = at.toISOString();
  const upsert = (scope: string, period: string) =>
    db
      .prepare(
        `INSERT INTO review_spend (scope, period, usd_micros, updated_at)
           SELECT ?, ?, ?, ? WHERE ${guard.sql}
           ON CONFLICT(scope, period) DO UPDATE SET
             usd_micros = usd_micros + excluded.usd_micros, updated_at = excluded.updated_at
           RETURNING usd_micros`,
      )
      .bind(scope, period, micros, updatedAt, ...guard.binds);
  return {
    micros,
    platform: upsert(PLATFORM_SCOPE, monthPeriod(at)),
    project: upsert(projectScope(subject.projectId), dayPeriod(at)),
  };
}

function percentOf(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

/**
 * Tell the operator about each crossing. Every crossing is logged; the
 * platform month's also raises an operational alert (an issue in
 * `OPS_ALERT_PROJECT`, and mail to `OPS_ALERT_EMAIL`), titled by period and
 * threshold so each is filed once. A project's daily crossing is logged only:
 * an issue per busy project per day would bury the alert that matters.
 */
export async function announceCrossings(
  env: OpsAlertEnv,
  logger: Logger,
  subject: ReviewBudgetSubject,
  found: readonly BudgetCrossing[],
): Promise<void> {
  for (const crossing of found) {
    const fields = {
      event: "review_budget_threshold",
      scope: crossing.scope,
      period: crossing.period,
      thresholdPercent: Math.round(crossing.ratio * 100),
      spentUsd: Number(crossing.spentUsd.toFixed(4)),
      capUsd: crossing.capUsd,
      project: subject.projectName,
    };
    if (crossing.scope === "project") {
      logger.warn("AI review spend crossed a project's daily budget threshold", fields);
      continue;
    }
    logger.warn("AI review spend crossed the platform monthly budget threshold", fields);
    try {
      await raiseOpsAlert(env, logger, {
        title: `AI review spend reached ${percentOf(crossing.ratio)} of the ${formatUsd(crossing.capUsd)} monthly budget (${crossing.period})`,
        body: [
          `Platform-paid AI review has spent ${formatUsd(crossing.spentUsd)} of the ${formatUsd(crossing.capUsd)} budget for ${crossing.period} (UTC).`,
          crossing.ratio >= 1
            ? "New reviews are refused with a failing verdict that asks for a person until the month rolls over. Raise REVIEW_BUDGET_MONTHLY_USD to lift the cap."
            : "Reviews still run. At 100% they are refused with a failing verdict that asks for a person.",
          `The crossing was recorded by a review of ${subject.projectName}.`,
        ].join("\n\n"),
      });
    } catch (error) {
      logger.error(
        "Review budget alert could not be raised",
        error instanceof Error ? error : new Error(String(error)),
        fields,
      );
    }
  }
}

/** One admitted call, and which in-flight totals still count its estimate. */
interface InFlightCall {
  estimate: number;
  inReview: boolean;
  inLedger: boolean;
}

/**
 * A call skipped because its caller had already given up on it (SI-83). The
 * evaluator has stopped waiting by then and reports its own timeout, so this
 * message is read only by a caller that ignored its own deadline.
 */
function notStarted(): LlmProviderResponseError {
  return new LlmProviderResponseError(
    "AI review call was not sent: the review's deadline passed before it could start.",
  );
}

/** Rough tokens for a prompt, at the conservative ~4 chars per token. */
function estimateInputTokens(messages: readonly Message[]): number {
  return Math.ceil(messages.reduce((sum, m) => sum + m.content.length, 0) / 4);
}

/**
 * A Workers AI provider held to the review budgets.
 *
 * A wrapper rather than a branch in the evaluator, so the evaluator's own
 * contract carries the refusal: a {@link LlmProviderResponseError} becomes a
 * failing verdict with this message as its reason, never a pass and never a
 * missing gate. Every call is checked, so a review read in several parts stops
 * at the part that would carry it past a cap.
 */
export class BudgetedLlmProvider implements LlmProvider {
  constructor(
    private readonly inner: LlmProvider,
    private readonly opts: {
      env: OpsAlertEnv;
      logger: Logger;
      config: ReviewBudgetConfig;
      subject: ReviewBudgetSubject;
      waitUntil?: (promise: Promise<unknown>) => void;
      now?: () => Date;
    },
  ) {}

  /** Dollars charged since the last {@link takeSpend}, at `config.prices`. */
  private spentUsd = 0;

  /** Models that were charged for since the last {@link takeSpend}. */
  private spentModels = new Set<string>();

  /** The policy's `review.budgetUsd` for the review in progress, if it set one. */
  private reviewCapUsd: number | undefined;

  /**
   * Start pricing one review: forget what was charged before it, and refuse
   * any call that could carry this review past `capUsd` (the policy's
   * `review.budgetUsd`), counting its finished calls at what they cost and
   * the ones still running at their estimate. `ReviewCostEvaluator` calls it.
   */
  startReview(capUsd?: number): void {
    this.takeSpend();
    this.reviewCapUsd =
      capUsd !== undefined && Number.isFinite(capUsd) && capUsd > 0 ? capUsd : undefined;
  }

  /**
   * What this provider has charged since the last call, and on which models,
   * and start counting again. One evaluation calls it once, after its review,
   * to price that review on its own (SI-38): `ReviewCostEvaluator`.
   */
  takeSpend(): { usd: number; models: string[] } {
    const spent = { usd: this.spentUsd, models: [...this.spentModels].sort() };
    this.spentUsd = 0;
    this.spentModels.clear();
    return spent;
  }

  /** {@link takeSpend}'s dollars alone. */
  takeSpentUsd(): number {
    return this.takeSpend().usd;
  }

  /**
   * The estimates of this provider's admitted calls that have not yet been
   * charged to {@link spentUsd}. A review in parts runs several calls at once
   * (SI-34), so the per-review cap counts the others still running at their
   * estimate. A call leaves this total in the same step its cost joins
   * `spentUsd`, so no admission counts a call both ways (SI-88).
   */
  private reviewInFlightUsd = 0;

  /**
   * The estimates of this provider's admitted calls that have not yet recorded
   * their spend in D1. Each admission reads the recorded totals and adds these,
   * so two parts that each fit cannot both be admitted past a cap that only
   * one fits under.
   */
  private ledgerInFlightUsd = 0;

  /**
   * Serializes this provider's budget admissions with its spend recordings
   * (SI-88). An admission reads D1 and the in-flight total; a recording writes
   * D1 and leaves the in-flight total. If a recording landed during an
   * admission's read, the admission would see the call's recorded spend AND
   * its estimate and count it twice, refusing a call that fits. Under the lock
   * each call is counted exactly once: as in flight before it records, as
   * recorded after. Only the D1 steps take it; model calls still run in
   * parallel.
   */
  private ledgerLock: Promise<void> = Promise.resolve();

  private async underLedgerLock<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.ledgerLock;
    let release = () => {};
    this.ledgerLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }

  async run(
    model: string,
    messages: Message[],
    options?: RunOptions,
  ): Promise<Result<LlmResponse, AppError>> {
    const { env, logger, config, subject } = this.opts;
    const now = this.opts.now ?? (() => new Date());
    const estimate = usdForUsage(
      model,
      {
        inputTokens: estimateInputTokens(messages),
        outputTokens: options?.maxOutputTokens ?? MAX_OUTPUT_TOKENS,
      },
      config.prices,
    );
    // A ticket the caller already marked skipped stays skipped, so the check
    // below refuses it.
    const ticket = options?.ticket;
    if (ticket && ticket.state !== "skipped") ticket.state = "waiting";
    if (this.givenUp(options)) return err(notStarted());
    // Synchronous from the check to the increment, so a call started alongside
    // this one sees it.
    const cap = this.reviewCapUsd;
    if (cap !== undefined && this.spentUsd + this.reviewInFlightUsd + estimate > cap) {
      logger.info("AI review call refused: it could pass the policy's per-review budget", {
        projectId: subject.projectId,
        model,
        capUsd: cap,
        spentUsd: Number(this.spentUsd.toFixed(6)),
        estimateUsd: Number(estimate.toFixed(6)),
      });
      return err(
        new LlmProviderResponseError(
          `AI review was not run in full: it could pass this project's per-review budget of ${formatReviewBudgetUsd(cap)} (review.budgetUsd in .stratum/policy.yaml), with ${formatReviewBudgetUsd(this.spentUsd)} spent on this review so far. A person needs to review this change, or raise review.budgetUsd on the base branch and re-run the evaluation.`,
        ),
      );
    }
    const call: InFlightCall = { estimate, inReview: true, inLedger: false };
    this.reviewInFlightUsd += estimate;
    try {
      const decision = await this.underLedgerLock(async () => {
        const admitted = await checkReviewBudget(
          env.DB,
          logger,
          config,
          subject,
          estimate + this.ledgerInFlightUsd,
          now(),
        );
        if (admitted.admitted) {
          this.ledgerInFlightUsd += estimate;
          call.inLedger = true;
        }
        return admitted;
      });
      if (!decision.admitted) {
        return err(new LlmProviderResponseError(decision.reason));
      }
      // The budget read can outlast the review's deadline when parts queue
      // behind it. A part that would start late is skipped, not sent: nobody
      // reads its answer, and it would still be billed and still count here.
      if (this.givenUp(options)) return err(notStarted());
      // Marked in the same step as the check above, so a caller that gives up
      // from here on knows the call went out and charges for it.
      if (ticket) ticket.state = "sent";
      return await this.callAndRecord(model, messages, options, call);
    } finally {
      // A call that never charged anything leaves both totals here. Taking
      // it out of the ledger total outside the lock is safe: D1 did not change,
      // so an admission that still counts it only counts more, never less.
      if (call.inReview) this.reviewInFlightUsd -= estimate;
      if (call.inLedger) this.ledgerInFlightUsd -= estimate;
    }
  }

  /**
   * Whether the caller has given up on this call: it marked the call skipped
   * (SI-115), or its deadline has passed (SI-83). Either way the call is not
   * sent, and the ticket says so.
   */
  private givenUp(options: RunOptions | undefined): boolean {
    const ticket = options?.ticket;
    if (ticket?.state === "skipped" || this.pastDeadline(options)) {
      if (ticket) ticket.state = "skipped";
      return true;
    }
    return false;
  }

  /** Whether the caller's deadline for this call has already passed (SI-83). */
  private pastDeadline(options: RunOptions | undefined): boolean {
    const deadlineAt = options?.deadlineAt;
    if (deadlineAt === undefined) return false;
    const now = this.opts.now ?? (() => new Date());
    return now().getTime() >= deadlineAt;
  }

  private async callAndRecord(
    model: string,
    messages: Message[],
    options: RunOptions | undefined,
    call: InFlightCall,
  ): Promise<Result<LlmResponse, AppError>> {
    const { env, logger, config, subject } = this.opts;
    const now = this.opts.now ?? (() => new Date());
    // The evaluator's output budget, JSON schema and reasoning effort reach
    // the model through here: without them Workers AI answers on its own
    // 256-token default.
    const result = await this.inner.run(model, messages, options);

    // What the provider billed, where it said; an estimate where it answered
    // without counts; nothing for a failure that produced no tokens.
    let usage: LlmUsage | undefined;
    if (result.success) {
      usage = result.data.usage ?? {
        inputTokens: estimateInputTokens(messages),
        outputTokens: Math.ceil(result.data.text.length / 4),
      };
    } else if (result.error instanceof LlmProviderResponseError) {
      usage = result.error.usage;
    }
    if (usage) {
      const usd = usdForUsage(model, usage, config.prices);
      // One step: the per-review check now counts this call by what it cost.
      this.spentUsd += usd;
      this.reviewInFlightUsd -= call.estimate;
      call.inReview = false;
      this.spentModels.add(model);
      // Awaited: the next part's check must see this part's spend. Recorded and
      // taken out of the in-flight total under the lock, so no admission reads
      // it both ways (SI-88).
      const found = await this.underLedgerLock(async () => {
        const crossings = await recordReviewSpend(env.DB, logger, config, subject, usd, now());
        if (call.inLedger) {
          this.ledgerInFlightUsd -= call.estimate;
          call.inLedger = false;
        }
        return crossings;
      });
      if (found.length > 0) {
        // Off the review's clock where the runtime allows: filing an issue
        // and sending mail must not eat into the deadline the verdict has.
        const announcing = announceCrossings(env, logger, subject, found);
        if (this.opts.waitUntil) this.opts.waitUntil(announcing);
        else await announcing;
      }
    }
    return result;
  }
}

/**
 * The AI review evaluator, with what its review cost attached to the result as
 * `usdMicros` (SI-38), so the change page can show dollars per review next to
 * the verdict. The figure is the budgeted provider's own: the same prices, and
 * the same cached-input discount, that the budgets were charged.
 *
 * Reads the provider's running total once per evaluation. One evaluator owns
 * its provider (both are built per evaluation in `buildEvaluators`), so the
 * total covers exactly this review, every part of a large diff included.
 */
export class ReviewCostEvaluator implements Evaluator {
  constructor(
    /** The evaluator that reviews: the platform `LLMEvaluator`. */
    readonly inner: Evaluator,
    private readonly provider: Pick<BudgetedLlmProvider, "startReview" | "takeSpend">,
  ) {}

  async evaluate(
    diff: string,
    policy: EvalPolicy,
    logger: Logger,
    context?: EvaluationContext,
  ): Promise<Result<EvalResult, AppError>> {
    this.provider.startReview(policy.review?.budgetUsd);
    const result = await this.inner.evaluate(diff, policy, logger, context);
    const { usd, models } = this.provider.takeSpend();
    if (!result.success) return result;
    return ok({
      ...result.data,
      usdMicros: Math.round(usd * MICROS_PER_USD),
      ...(models.length > 0 ? { llmModel: models.join(", ") } : {}),
    });
  }
}

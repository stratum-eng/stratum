/**
 * The review budget an eval run gives each review (SI-223).
 *
 * Production runs every AI review as a reviewer job (SI-33), with the job's
 * budget from `ASYNC_REVIEW_TIMEOUT_MS` in `[env.production.vars]`: 10 minutes
 * today. `job`, the default, measures that: the `llm` entry carries the job's
 * budget as `jobBudgetMs`, less the grace the outer deadline adds, exactly as
 * `withJobBudget` in src/services/review-job.ts sets it, so the per-call
 * timeout and the review's deadline follow it. `inline` is the old behaviour:
 * the longest timeout a policy may set inline, 120 seconds.
 */
import { readFileSync } from "node:fs";
import { MAX_LLM_TIMEOUT_MS } from "../../src/evaluation/limits";
import { EVALUATOR_DEADLINE_GRACE_MS } from "../../src/services/change-flow";
import { asyncReviewTimeoutMs } from "../../src/services/review-job";

export type BudgetMode = "job" | "inline";

export const BUDGET_MODES: readonly BudgetMode[] = ["job", "inline"];

/** The reviewer job's budget when wrangler.toml doesn't set one we can read. */
export const DEFAULT_JOB_BUDGET_MS = 600_000;

/** The repository's own wrangler.toml, where production's vars are. */
export const WRANGLER_TOML = new URL("../../wrangler.toml", import.meta.url);

export function budgetMode(value: string): BudgetMode {
  if (!BUDGET_MODES.includes(value as BudgetMode)) {
    throw new Error(`--budget must be one of ${BUDGET_MODES.join(", ")}`);
  }
  return value as BudgetMode;
}

/**
 * `ASYNC_REVIEW_TIMEOUT_MS` as `[env.production.vars]` sets it, read with the
 * Worker's own rules (a positive whole number, at most 15 minutes), or
 * undefined when the section or the var is missing or unusable. Comment lines
 * and other sections don't count.
 */
export function productionJobTimeoutMs(toml: string): number | undefined {
  let inSection = false;
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]\s*(#.*)?$/.exec(line);
    if (header) {
      inSection = header[1]?.trim() === "env.production.vars";
      continue;
    }
    if (!inSection) continue;
    const entry = /^ASYNC_REVIEW_TIMEOUT_MS\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))\s*(#.*)?$/.exec(
      line,
    );
    if (!entry) continue;
    const value = entry[1] ?? entry[2] ?? entry[3] ?? "";
    return asyncReviewTimeoutMs({ ASYNC_REVIEW_TIMEOUT_MS: value });
  }
  return undefined;
}

/** The file's text, or undefined when it can't be read. */
function readText(path: string | URL): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

export type ReviewBudget = {
  mode: BudgetMode;
  /** The whole review's budget: the reviewer job's, or the inline ceiling. */
  budgetMs: number;
  /** Where `budgetMs` came from, for the summary header. */
  source: string;
  /** What the `llm` entry carries as `jobBudgetMs`; undefined inline. */
  jobBudgetMs?: number;
};

/**
 * The budget for `mode`. `job` reads production's reviewer job timeout from
 * `wranglerToml` (the repository's own file unless a test passes a fixture),
 * falling back to {@link DEFAULT_JOB_BUDGET_MS}; `inline` is 120 seconds.
 */
export function reviewBudget(
  mode: BudgetMode,
  wranglerToml: string | URL = WRANGLER_TOML,
): ReviewBudget {
  if (mode === "inline") {
    return { mode, budgetMs: MAX_LLM_TIMEOUT_MS, source: "inline ceiling" };
  }
  const text = readText(wranglerToml);
  const fromToml = text === undefined ? undefined : productionJobTimeoutMs(text);
  const budgetMs = fromToml ?? DEFAULT_JOB_BUDGET_MS;
  return {
    mode,
    budgetMs,
    source: fromToml === undefined ? "default (wrangler.toml unset)" : "wrangler.toml production",
    jobBudgetMs: Math.max(1, budgetMs - EVALUATOR_DEADLINE_GRACE_MS),
  };
}

/** One line for the run's summary header. */
export function describeBudget(budget: ReviewBudget): string {
  const seconds = Math.round(budget.budgetMs / 1000);
  return budget.mode === "job"
    ? `reviewer job, ${seconds} s per review (${budget.source})`
    : `inline, ${seconds} s per call`;
}

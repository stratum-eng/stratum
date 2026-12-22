import { describe, expect, it } from "vitest";
import { llmTimeoutMs, MAX_LLM_TIMEOUT_MS } from "../../src/evaluation/limits";
import { EVALUATOR_DEADLINE_GRACE_MS } from "../../src/services/change-flow";
import {
  budgetMode,
  DEFAULT_JOB_BUDGET_MS,
  describeBudget,
  productionJobTimeoutMs,
  reviewBudget,
} from "./budget";

const FIXTURE = new URL("./fixtures/wrangler.toml", import.meta.url);
const MISSING = new URL("./fixtures/no-such-wrangler.toml", import.meta.url);

describe("review eval budget (SI-223)", () => {
  it("--budget job reads production's reviewer job timeout from wrangler.toml", () => {
    const budget = reviewBudget("job", FIXTURE);
    expect(budget.budgetMs).toBe(480_000);
    expect(budget.source).toBe("wrangler.toml production");
    expect(budget.jobBudgetMs).toBe(480_000 - EVALUATOR_DEADLINE_GRACE_MS);
  });

  it("--budget job falls back to 600,000 ms when the file is missing", () => {
    const budget = reviewBudget("job", MISSING);
    expect(DEFAULT_JOB_BUDGET_MS).toBe(600_000);
    expect(budget.budgetMs).toBe(600_000);
    expect(budget.jobBudgetMs).toBe(600_000 - EVALUATOR_DEADLINE_GRACE_MS);
    expect(describeBudget(budget)).toContain("default");
  });

  it("--budget inline gives 120,000 ms and no job budget", () => {
    const budget = reviewBudget("inline", FIXTURE);
    expect(budget.budgetMs).toBe(120_000);
    expect(budget.budgetMs).toBe(MAX_LLM_TIMEOUT_MS);
    expect(budget.jobBudgetMs).toBeUndefined();
  });

  it("reads only [env.production.vars], skipping comments and other sections", () => {
    expect(productionJobTimeoutMs('[vars]\nASYNC_REVIEW_TIMEOUT_MS = "111000"\n')).toBeUndefined();
    expect(
      productionJobTimeoutMs(
        '[env.production.vars]\n# ASYNC_REVIEW_TIMEOUT_MS = "1"\nOTHER = "2"\n[env.staging.vars]\nASYNC_REVIEW_TIMEOUT_MS = "300000"\n',
      ),
    ).toBeUndefined();
    expect(
      productionJobTimeoutMs("[env.production.vars]\nASYNC_REVIEW_TIMEOUT_MS = 450000\n"),
    ).toBe(450_000);
  });

  it("applies the Worker's own rules to the value", () => {
    const vars = (value: string) => `[env.production.vars]\nASYNC_REVIEW_TIMEOUT_MS = "${value}"\n`;
    // Clamped to the 15-minute queue consumer limit, as the Worker clamps it.
    expect(productionJobTimeoutMs(vars("5000000"))).toBe(900_000);
    // Unusable values fall back to the default rather than a guess.
    for (const bad of ["", "ten minutes", "-1", "0", "1.5"]) {
      expect(productionJobTimeoutMs(vars(bad))).toBeUndefined();
    }
  });

  it("gives each call the job's budget, as production's reviewer job does", () => {
    const { jobBudgetMs } = reviewBudget("job", FIXTURE);
    // A candidate at the inline ceiling, and the gate's model with no timeout.
    expect(llmTimeoutMs({ timeoutMs: MAX_LLM_TIMEOUT_MS, jobBudgetMs })).toBe(jobBudgetMs);
    expect(llmTimeoutMs({ jobBudgetMs })).toBe(jobBudgetMs);
  });

  it("refuses an unknown --budget", () => {
    expect(budgetMode("job")).toBe("job");
    expect(budgetMode("inline")).toBe("inline");
    expect(() => budgetMode("forever")).toThrow("--budget must be one of job, inline");
  });

  it("reads the repository's own wrangler.toml by default", () => {
    // Production sets 10 minutes today; the test only checks it is read, not
    // defaulted, so changing the var doesn't break it.
    expect(reviewBudget("job").source).toBe("wrangler.toml production");
  });
});

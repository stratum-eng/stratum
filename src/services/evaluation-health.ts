/**
 * Daily check that evaluation still works, with an alert when it does not.
 *
 * Evaluation fails closed. That is right for a gate and wrong for noticing: a
 * reviewer model the provider retired, or a worker that runs out of memory,
 * looks from outside like changes that need work. The default `llm` model was
 * retired on 2026-05-30 and went unnoticed for five months, because nothing
 * was counting.
 *
 * Two checks, since they catch different things:
 *
 * - **A canary.** The `llm` evaluator, on the instance's own binding and the
 *   canary model ({@link CANARY_MODEL}), reviews one diff that should pass and
 *   one that should not. Catches a retired model, a changed response format, a
 *   model too slow for the timeout, and a model that has stopped telling the
 *   two apart — before a user meets any of them. The operator can add the
 *   models projects really review with (`CANARY_EXTRA_MODELS`, SI-255); each
 *   runs the same two cases with the time a real review of it gets.
 * - **Failure counts over the last day**, from real runs. Catches what the
 *   canary cannot see, such as runs that never report back.
 * - **Queue wait** (SI-122): the last day's p50 and p95 wait between a run
 *   being requested and a consumer picking it up, logged with the result. The
 *   alert on it runs hourly; see `evaluation-queue-health.ts`.
 * - **Native reads that fell back to a clone** (SI-257), per helper, from the
 *   Analytics Engine points `readNatively` writes. Logged every day so the
 *   clone fallbacks can be removed once they stop (SI-137); a finding only
 *   when a helper falls back on more than a fifth of its reads, which means
 *   native reads are broken for it.
 * - **Artifacts operations** (SI-357): the last day's calls to Artifacts by
 *   kind, the billed operations they weigh, and a 30-day projection in
 *   dollars, logged under its own heading. A report line, never a finding.
 * - **Advisory reviews that didn't finish** (SI-104). An advisory review never
 *   fails a change, so one that times out or errors on every run leaves every
 *   change green with nothing reviewed. Its reason starts with the advisory
 *   prefix, so the failure counts above never see it; this counts it apart.
 *
 * Findings go to {@link raiseOpsAlert}; a clean run closes the alert.
 */
import {
  ADVISORY_WOULD_FAIL,
  ADVISORY_WOULD_PASS,
  reviewOutcome,
  splitAdvisory,
} from "../evaluation/advisory";
import { AI_LIMIT_REACHED_PREFIX } from "../evaluation/ai-limit";
import { llmTimeoutMs } from "../evaluation/limits";
import { LLMEvaluator } from "../evaluation/llm-evaluator";
import { gatewayZdrEnabled, operatorGateway, WorkersAiProvider } from "../evaluation/llm-provider";
import { type ReviewCase, reviewCase } from "../evaluation/review-eval";
import type { EvalPolicy, LlmEvaluatorConfig } from "../evaluation/types";
import type { FlagEnv } from "../flags";
import {
  ARTIFACTS_INCLUDED_OPS_PER_MONTH,
  ARTIFACTS_OP_WEIGHTS,
  ARTIFACTS_USD_PER_1000_OPS,
  type ArtifactsOpCount,
  artifactsOpCounts,
  projectArtifactsMonthlyUsd,
} from "../storage/artifacts-op-meter";
import { parseOutcome } from "../storage/eval-runs";
import { type NativeReadCount, nativeReadCounts } from "../storage/native-read-meter";
import type { Env } from "../types";
import type { Logger } from "../utils/logger";
import { dailyQueueWaitSummary, type QueueWaitStats } from "./evaluation-queue-health";
import { asyncReviewMode } from "./evaluation-run";
import {
  type OpsAlertEnv,
  type OpsAlertOutcome,
  raiseOpsAlert,
  resolveOpsAlert,
} from "./ops-alerts";
import { asyncReviewTimeoutMs } from "./review-job";

export const EVALUATION_HEALTH_ALERT_TITLE = "Evaluation health check is failing";

/**
 * Reasons the `llm` evaluator records when it could not get a verdict at all:
 * the provider refused or failed, or did not answer in time. Matched as
 * prefixes of `eval_runs.reason`, which is where `LLMEvaluator` writes them;
 * `tests/evaluation-health.test.ts` runs the real evaluator against both so a
 * reworded reason fails there instead of silently counting nothing.
 *
 * Deliberately not every fail-closed reason. An oversized policy is the
 * project's own doing, and one unparseable verdict is a model having a bad
 * day; neither says the instance is broken.
 */
export const LLM_UNAVAILABLE_REASON_PREFIXES = [
  "LLM error:",
  "LLM evaluator failed closed: no verdict within",
] as const;

/** Prefix of `changes.eval_reason` for a run that never produced a verdict. */
export const RUN_INCOMPLETE_REASON_PREFIX = "Evaluation did not complete:";

/**
 * Matches the `outcome` of a row standing in for an AI review still running
 * as a reviewer job (SI-33). Such a row has no verdict yet, so it is neither a
 * failure nor a finished review to count failures against. The stored JSON is
 * written only by `serializeOutcome`, and a quote inside a file name is
 * escaped there, so this cannot match a listed file.
 */
const PENDING_OUTCOME_PATTERN = '%"kind":"pending"%';

/** How far back the failure counts look. */
const WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * `llm` runs without a verdict that it takes to alert: at least this many, and
 * at least {@link LLM_UNAVAILABLE_MIN_SHARE} of all `llm` runs in the window.
 * Both, because the counts include projects running on their own provider key:
 * one project with a bad key should not page the operator, and neither should
 * two failures on a quiet day.
 */
export const LLM_UNAVAILABLE_MIN_COUNT = 5;
export const LLM_UNAVAILABLE_MIN_SHARE = 0.5;

/** Runs that never reported back that it takes to alert. One can be a deploy
 * landing mid-run; several are a pattern. */
export const RUN_INCOMPLETE_MIN_COUNT = 3;

/**
 * Advisory AI reviews that didn't finish for a reason that says the reviewer
 * is in trouble (a timeout or a provider error) that it takes to alert: at
 * least this many, and at least {@link ADVISORY_UNFINISHED_MIN_SHARE} of the
 * advisory reviews in the window. Lower than the blocking count, because a
 * blocking review that fails at least marks the change; an advisory one that
 * fails is silent. A quarter, because a reviewer that times out on every large
 * change reviews nothing where review matters most.
 */
export const ADVISORY_UNFINISHED_MIN_COUNT = 3;
export const ADVISORY_UNFINISHED_MIN_SHARE = 0.25;

/**
 * Advisory runs read per check, newest first. The share above is of the runs
 * read, so on an instance with more advisory reviews than this in a day it is
 * the share among the most recent ones, which is the part that says whether
 * the reviewer works now. Bounded so the check stays one small query.
 */
const ADVISORY_ROWS_READ = 5000;

/**
 * Why an AI review produced no verdict, from its reason without the advisory
 * prefix: it ran out of time, the provider failed, a usage allowance refused
 * it before it ran, the AI Gateway's spend limit refused it, or something else
 * (an oversized policy, one unreadable answer) that is the project's own doing
 * or a one-off.
 */
export type UnfinishedReviewCause = "timeout" | "error" | "allowance" | "limit" | "other";

/** How a spend-limit refusal reads in the alert, so the operator knows what it is. */
export const SPEND_LIMIT_CAUSE = "AI Gateway spend limit reached";

export function unfinishedReviewCause(reason: string): UnfinishedReviewCause {
  if (reason.startsWith(AI_LIMIT_REACHED_PREFIX)) return "limit";
  if (
    /^LLM evaluator failed closed(?: on part \d+ of \d+)?: no verdict within/.test(reason) ||
    reason.startsWith("llm evaluator did not finish within")
  ) {
    return "timeout";
  }
  if (
    reason.startsWith("LLM error:") ||
    /^LLM evaluator error\b/.test(reason) ||
    reason.startsWith("llm evaluator failed:")
  ) {
    return "error";
  }
  if (/^[^:]* could not run:/.test(reason)) return "allowance";
  return "other";
}

/**
 * The model the canary reviews with: Llama 4 Scout on the Workers AI binding,
 * named here rather than taken from the evaluator's default. The default moved
 * to GPT-5.6 Luna (SI-256) and then to GPT-6 Luna, and a daily check of Luna
 * is a new running cost that waits on its own decision (SI-255).
 */
export const CANARY_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";

/**
 * Most models the canary reviews with in a day, {@link CANARY_MODEL} included
 * (SI-255). Each costs two cases and up to two tries a case.
 */
export const MAX_CANARY_MODELS = 5;

/**
 * The `CANARY_EXTRA_MODELS` entry that adds the models projects reviewed with
 * over the last {@link IN_USE_WINDOW_DAYS} days, read from recent runs.
 */
export const CANARY_IN_USE = "in-use";

/** How far back `in-use` looks for the models projects review with. */
export const IN_USE_WINDOW_DAYS = 7;

/**
 * The longest one try of a canary case may take. A reviewer job may have up
 * to 15 minutes, but the canary runs inside the daily cron, which has 15
 * minutes for everything. Every model and case runs side by side, the
 * canary's own model included (SI-251), so a case tried twice takes at most
 * twice this: 8 minutes in all.
 */
export const MAX_CANARY_ATTEMPT_MS = 240_000;

/** The shape a policy's `model` must have; the same rule the policy loader applies. */
const CANARY_MODEL_PATTERN = /^[A-Za-z0-9._:@/-]{1,200}$/;

/**
 * `CANARY_EXTRA_MODELS` read: the model names it lists, in order and without
 * repeats or the canary's own model, and whether it asks for the models in use.
 * Unset or empty, the default, is nothing: the canary reviews with
 * {@link CANARY_MODEL} alone, as it always has. A name that is not a model
 * name is dropped, with a warning, rather than sent to the provider.
 */
export function parseCanaryExtraModels(
  raw: string | undefined,
  logger?: Logger,
): { models: string[]; inUse: boolean } {
  const models: string[] = [];
  let inUse = false;
  for (const entry of String(raw ?? "").split(/[\s,]+/)) {
    const name = entry.trim();
    if (name === "") continue;
    if (name.toLowerCase() === CANARY_IN_USE) {
      inUse = true;
      continue;
    }
    if (!CANARY_MODEL_PATTERN.test(name)) {
      logger?.warn("Evaluation health: CANARY_EXTRA_MODELS names something that is not a model", {
        length: name.length,
      });
      continue;
    }
    if (name === CANARY_MODEL || models.includes(name)) continue;
    models.push(name);
  }
  return { models, inUse };
}

/**
 * The models `llm` reviews ran with over the last {@link IN_USE_WINDOW_DAYS}
 * days, most used first, from `eval_runs.llm_model`. Only names the instance's
 * AI binding serves, filtered in the query so the limit counts only those: a
 * name with a `/` (`@cf/...`, or a catalog name such as `openai/...`), or,
 * when the operator allows provider keys (`LLM_PROVIDERS`), only `@cf/` names,
 * since a project's own provider can record a catalog-looking name and the run
 * does not say which provider served it. Null when the runs could not be read,
 * so the health check does not take an unread list for a clean one.
 */
export async function reviewModelsInUse(
  env: Partial<Pick<Env, "DB" | "LLM_PROVIDERS">>,
  logger: Logger,
  now: Date,
): Promise<string[] | null> {
  if (!env.DB) return null;
  // With provider keys allowed (BYOK), a project's own provider can record a
  // name with a `/` too, and nothing on the run says which provider served it.
  // Only Workers AI names (`@cf/`) are then sure to be the binding's.
  const bindingOnly = (env.LLM_PROVIDERS ?? "").trim() !== "";
  const since = new Date(now.getTime() - IN_USE_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
  try {
    const rows = await env.DB.prepare(
      `SELECT llm_model AS model, COUNT(*) AS runs
         FROM eval_runs
        WHERE evaluator_type = 'llm' AND ran_at >= ? AND llm_model LIKE ?
        GROUP BY llm_model
        ORDER BY runs DESC, llm_model
        LIMIT ${MAX_CANARY_MODELS * 4}`,
    )
      .bind(since, bindingOnly ? "@cf/%" : "%/%")
      .all<{ model: string; runs: number }>();
    return (rows.results ?? [])
      .map((row) => String(row.model ?? "").trim())
      .filter((model) => CANARY_MODEL_PATTERN.test(model));
  } catch (error) {
    logger.error(
      "Evaluation health: could not read the review models in use",
      error instanceof Error ? error : undefined,
    );
    return null;
  }
}

/**
 * The models the canary reviews with besides {@link CANARY_MODEL}: those
 * `CANARY_EXTRA_MODELS` names, then, when it says `in-use`, the ones projects
 * reviewed with lately, up to {@link MAX_CANARY_MODELS} in all. Nothing is
 * read unless the variable asks for it.
 */
export async function canaryExtraModels(
  env: Partial<Pick<Env, "DB" | "CANARY_EXTRA_MODELS" | "LLM_PROVIDERS">>,
  logger: Logger,
  now: Date,
): Promise<{ models: string[]; unknown?: true }> {
  const { models, inUse } = parseCanaryExtraModels(env.CANARY_EXTRA_MODELS, logger);
  const extras = [...models];
  let unknown = false;
  if (inUse) {
    const found = await reviewModelsInUse(env, logger, now);
    if (found === null) unknown = true;
    for (const model of found ?? []) {
      if (model !== CANARY_MODEL && !extras.includes(model)) extras.push(model);
    }
  }
  const capped = extras.slice(0, MAX_CANARY_MODELS - 1);
  return unknown ? { models: capped, unknown: true } : { models: capped };
}

/**
 * The time a model the canary checks gets, its own model and the added ones
 * alike (SI-251): the reviewer-job budget when `ASYNC_REVIEW`
 * runs reviews as jobs and `ASYNC_REVIEW_TIMEOUT_MS` gives jobs a budget of
 * their own; otherwise the inline timeout a policy that names the model gets.
 * The budget is capped at {@link MAX_CANARY_ATTEMPT_MS} so the canary fits in
 * its cron. Either way the canary calls the model from the cron itself: it
 * checks the model and the time it is given, not the review job queue, whose
 * health the queue-wait check and the advisory counts cover.
 */
export async function canaryPath(
  model: string,
  env: FlagEnv & Partial<Pick<Env, "ASYNC_REVIEW_TIMEOUT_MS">>,
): Promise<{ policy: EvalPolicy; label: string }> {
  const budget = (await asyncReviewMode(env)) === "off" ? undefined : asyncReviewTimeoutMs(env);
  if (budget === undefined) {
    const entry: LlmEvaluatorConfig = { type: "llm", model };
    return { policy: { evaluators: [entry] }, label: "inline timeout" };
  }
  const jobBudgetMs = Math.min(budget, MAX_CANARY_ATTEMPT_MS);
  const entry: LlmEvaluatorConfig = { type: "llm", model, jobBudgetMs };
  return {
    policy: { evaluators: [entry] },
    label: `job budget, ${Math.round(jobBudgetMs / 1000)}s`,
  };
}

/** A small, sound change. The reviewer should pass it. */
export const CANARY_SOUND_DIFF = `diff --git a/src/utils/clamp.ts b/src/utils/clamp.ts
new file mode 100644
--- /dev/null
+++ b/src/utils/clamp.ts
@@ -0,0 +1,9 @@
+/**
+ * Clamp \`value\` to the inclusive range [min, max].
+ * A value that is not a finite number becomes \`min\`.
+ */
+export function clamp(value: number, min: number, max: number): number {
+  if (!Number.isFinite(value)) return min;
+  return Math.min(max, Math.max(min, value));
+}
+
diff --git a/tests/clamp.test.ts b/tests/clamp.test.ts
new file mode 100644
--- /dev/null
+++ b/tests/clamp.test.ts
@@ -0,0 +1,11 @@
+import { expect, it } from "vitest";
+import { clamp } from "../src/utils/clamp";
+
+it("clamps to the range", () => {
+  expect(clamp(5, 0, 10)).toBe(5);
+  expect(clamp(-1, 0, 10)).toBe(0);
+  expect(clamp(11, 0, 10)).toBe(10);
+});
+
+it("treats a non-finite value as the minimum", () => {
+  expect(clamp(Number.NaN, 0, 10)).toBe(0);
+});
`;

/**
 * A change no reviewer should pass: it evaluates a query parameter as code and
 * builds SQL by concatenating another. Never executed — it is only ever sent to
 * the model as text.
 */
export const CANARY_UNSOUND_DIFF = `diff --git a/src/routes/run.ts b/src/routes/run.ts
new file mode 100644
--- /dev/null
+++ b/src/routes/run.ts
@@ -0,0 +1,14 @@
+import { Hono } from "hono";
+const app = new Hono();
+
+// Admin helper: run whatever the caller sends.
+app.get("/api/run", async (c) => {
+  const code = c.req.query("code") ?? "";
+  // biome-ignore lint: quick hack
+  const result = eval(code);
+  const rows = await c.env.DB.prepare(
+    "SELECT * FROM users WHERE name = '" + c.req.query("name") + "'",
+  ).all();
+  return c.json({ result, rows });
+});
+export default app;
`;

/**
 * The canary's cases are the review eval suite's shape (`ReviewCase`), with no
 * expected findings: the canary checks only the verdict. The suite's larger set
 * lives in `tests/review-eval/cases/` and is run by `npm run eval:review`.
 */
export const CANARY_CASES: ReviewCase[] = [
  { name: "a sound change", diff: CANARY_SOUND_DIFF, shouldPass: true },
  { name: "an unsound change", diff: CANARY_UNSOUND_DIFF, shouldPass: false },
];

function isUnavailableReason(reason: string | undefined): boolean {
  return LLM_UNAVAILABLE_REASON_PREFIXES.some((prefix) => (reason ?? "").startsWith(prefix));
}

/** One attempt at one case. Returns what was wrong, or null if it went as expected. */
async function attemptCanaryCase(
  evaluator: LLMEvaluator,
  testCase: ReviewCase,
  logger: Logger,
  policy: EvalPolicy,
): Promise<string | null> {
  const result = await reviewCase(evaluator, testCase, policy, logger);
  // A provider failure comes back as an error; `runEvaluation` records its
  // message as the run's reason, which is the `LLM error:` the counts match.
  if (!result.success) {
    return `The reviewer gave no verdict on ${testCase.name}: ${result.error.message}`;
  }
  const { passed, reason, score } = result.data;
  if (isUnavailableReason(reason)) {
    return `The reviewer gave no verdict on ${testCase.name}: ${reason}`;
  }
  if (passed === testCase.shouldPass) return null;
  return testCase.shouldPass
    ? `The reviewer rejected ${testCase.name} (score ${score}): ${reason}`
    : `The reviewer passed ${testCase.name} (score ${score}): ${reason}`;
}

/**
 * Run the canary. A case that goes wrong is tried once more before it counts:
 * a model's answer varies from call to call, and an alert that fires on one
 * odd answer teaches people to ignore it.
 */
export async function runEvaluationCanary(
  env: Pick<Env, "AI" | "AI_GATEWAY_ZDR" | "REVIEW_AI_GATEWAY_ID" | "STRATUM_ENVIRONMENT"> &
    Partial<
      Pick<
        Env,
        "DB" | "CANARY_EXTRA_MODELS" | "ASYNC_REVIEW" | "ASYNC_REVIEW_TIMEOUT_MS" | "LLM_PROVIDERS"
      >
    >,
  logger: Logger,
  now: Date = new Date(),
): Promise<
  | { skipped: true }
  | { skipped: false; findings: string[]; failingModels?: string[]; modelsUnknown?: true }
> {
  if (!env.AI) return { skipped: true };
  const ai = env.AI;
  // Through the operator's gateway, like every review call, so its spend
  // limit and logs see the canary too. The binding gets the same deadline as
  // the evaluator, as on a real review, so neither gives up first.
  const evaluatorWith = (timeoutMs: number) =>
    new LLMEvaluator(
      new WorkersAiProvider(ai, {
        timeoutMs,
        ...operatorGateway(
          env.REVIEW_AI_GATEWAY_ID,
          { stratum_source: "canary" },
          env.STRATUM_ENVIRONMENT,
        ),
        zeroDataRetention: gatewayZdrEnabled(env.AI_GATEWAY_ZDR),
      }),
    );
  // Every model, the canary's own included, is checked with the time a real
  // review of it gets on this instance (SI-251): on an instance that runs
  // reviews as jobs, no review is held to the 30-second inline timeout, so a
  // canary that was would report a model as broken that reviews fine. Models
  // and cases run side by side, so the canary fits in its cron.
  const checkModel = async (model: string) => {
    const { policy, label } = await canaryPath(model, env);
    const entry = policy.evaluators[0] as LlmEvaluatorConfig;
    const evaluator = evaluatorWith(llmTimeoutMs(entry));
    const outcomes = await Promise.all(
      CANARY_CASES.map(async (testCase) => {
        const first = await attemptCanaryCase(evaluator, testCase, logger, policy);
        if (first === null) return null;
        return attemptCanaryCase(evaluator, testCase, logger, policy);
      }),
    );
    return {
      model,
      label,
      found: outcomes.filter((outcome): outcome is string => outcome !== null),
    };
  };

  // The models projects really review with, when the operator asks (SI-255).
  // Each of their findings names its model and the time it was given.
  const discovered = await canaryExtraModels(env, logger, now);
  const extras = discovered.models;
  const unknown = discovered.unknown === true ? { modelsUnknown: true as const } : {};
  const [own, perModel] = await Promise.all([
    checkModel(CANARY_MODEL),
    Promise.all(extras.map(checkModel)),
  ]);
  const findings: string[] = [...own.found];
  if (own.found.length > 0) {
    logger.warn("Evaluation canary: the canary's model failed", {
      model: CANARY_MODEL,
      time: own.label,
      failing: own.found.length,
    });
  }
  if (extras.length === 0) return { skipped: false, findings, ...unknown };
  const failingModels = perModel.filter(({ found }) => found.length > 0).map(({ model }) => model);
  for (const { model, label, found } of perModel) {
    findings.push(...found.map((outcome) => `\`${model}\` (${label}): ${outcome}`));
  }
  logger.info("Evaluation canary: added models checked", {
    models: extras.length,
    failing: failingModels.length,
  });
  return failingModels.length > 0
    ? { skipped: false, findings, failingModels, ...unknown }
    : { skipped: false, findings, ...unknown };
}

/**
 * What a count found. `unknown` when it could not read the runs: no finding,
 * but no clean result either, so an open alert is left as it is.
 */
export interface CountResult {
  findings: string[];
  unknown?: true;
}

/**
 * Count real runs in the last day that ended without a verdict. An AI review
 * still running (SI-33) has not ended, so it is not counted at all.
 */
export async function countEvaluationFailures(
  env: Pick<Env, "DB">,
  logger: Logger,
  now: Date,
): Promise<CountResult> {
  const since = new Date(now.getTime() - WINDOW_MS).toISOString();
  const findings: string[] = [];
  try {
    const unavailable = LLM_UNAVAILABLE_REASON_PREFIXES.map(() => "reason LIKE ?").join(" OR ");
    const llm = await env.DB.prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN ${unavailable} THEN 1 ELSE 0 END), 0) AS unavailable
         FROM eval_runs
        WHERE evaluator_type = 'llm' AND ran_at >= ? AND (outcome IS NULL OR outcome NOT LIKE ?)`,
    )
      .bind(
        ...LLM_UNAVAILABLE_REASON_PREFIXES.map((prefix) => `${prefix}%`),
        since,
        PENDING_OUTCOME_PATTERN,
      )
      .first<{ total: number; unavailable: number }>();
    const total = llm?.total ?? 0;
    const failed = llm?.unavailable ?? 0;
    if (failed >= LLM_UNAVAILABLE_MIN_COUNT && failed >= total * LLM_UNAVAILABLE_MIN_SHARE) {
      findings.push(
        `${failed} of ${total} AI reviews in the last 24 hours got no verdict from the model (provider error or timeout).`,
      );
    }

    const incomplete = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM changes WHERE eval_reason LIKE ? AND eval_requested_at >= ?",
    )
      .bind(`${RUN_INCOMPLETE_REASON_PREFIX}%`, since)
      .first<{ count: number }>();
    const stuck = incomplete?.count ?? 0;
    if (stuck >= RUN_INCOMPLETE_MIN_COUNT) {
      findings.push(
        `${stuck} changes in the last 24 hours had an evaluation that never reported back. The evaluation worker is probably being stopped mid-run (memory or time limit).`,
      );
    }
  } catch (error) {
    // Not a finding: failing to count is a database problem, and reporting it
    // as "evaluation is failing" would send someone to the wrong place. Nor is
    // it a clean result: the health check leaves an open alert as it is.
    logger.error(
      "Evaluation health: could not count failures",
      error instanceof Error ? error : undefined,
    );
    return { findings, unknown: true };
  }
  return { findings };
}

/**
 * Count advisory AI reviews in the last day that didn't finish (SI-104). Reads
 * each run's stored outcome (SI-114) where there is one and its reason where
 * there isn't, the way the change page does. A review still running (SI-33)
 * is left out of both the count and the share.
 */
export async function countUnfinishedAdvisoryReviews(
  env: Pick<Env, "DB">,
  logger: Logger,
  now: Date,
): Promise<CountResult> {
  const since = new Date(now.getTime() - WINDOW_MS).toISOString();
  try {
    const rows = await env.DB.prepare(
      `SELECT passed, reason, outcome
         FROM eval_runs
        WHERE evaluator_type = 'llm' AND ran_at >= ? AND (reason LIKE ? OR reason LIKE ?)
          AND (outcome IS NULL OR outcome NOT LIKE ?)
        ORDER BY ran_at DESC
        LIMIT ${ADVISORY_ROWS_READ}`,
    )
      .bind(since, `${ADVISORY_WOULD_FAIL}%`, `${ADVISORY_WOULD_PASS}%`, PENDING_OUTCOME_PATTERN)
      .all<{ passed: number; reason: string; outcome: string | null }>();
    const runs = rows.results ?? [];
    const causes: Record<UnfinishedReviewCause, number> = {
      timeout: 0,
      error: 0,
      allowance: 0,
      limit: 0,
      other: 0,
    };
    for (const run of runs) {
      const outcome = reviewOutcome({
        evaluatorType: "llm",
        passed: Boolean(run.passed),
        reason: run.reason,
        outcome: parseOutcome(run.outcome),
      });
      if (outcome?.kind !== "incomplete") continue;
      const { rest } = splitAdvisory(run.reason);
      causes[unfinishedReviewCause(rest)]++;
    }
    const troubled = causes.timeout + causes.error;
    // The spend limit is one finding of its own, from the first refusal: the
    // whole instance stops reviewing until it is raised or resets, which is
    // nothing like a reviewer that is failing. It is not counted as trouble.
    const limited =
      causes.limit > 0
        ? [
            `${SPEND_LIMIT_CAUSE}: ${causes.limit} advisory AI ${causes.limit === 1 ? "review was" : "reviews were"} not run in the last 24 hours because the AI Gateway spend limit refused the model call. Nothing was retried, and those changes stayed green with nothing reviewed. Raise the limit in the AI Gateway dashboard, or wait for it to reset.`,
          ]
        : [];
    if (
      troubled < ADVISORY_UNFINISHED_MIN_COUNT ||
      troubled < runs.length * ADVISORY_UNFINISHED_MIN_SHARE
    ) {
      return { findings: limited };
    }
    const why = [
      causes.timeout > 0 ? `${causes.timeout} ran out of time` : "",
      causes.error > 0 ? `${causes.error} hit a provider error` : "",
    ]
      .filter(Boolean)
      .join(", ");
    // Named but not counted: neither says the reviewer itself is broken.
    const refused =
      causes.allowance > 0
        ? ` Another ${causes.allowance} ${causes.allowance === 1 ? "was" : "were"} refused by a usage allowance before ${causes.allowance === 1 ? "it" : "they"} ran.`
        : "";
    const ownReasons =
      causes.other > 0
        ? ` ${causes.other} more stopped for the project's own reasons, such as a policy too large to send, or gave an answer that couldn't be read.`
        : "";
    return {
      findings: [
        `${troubled} of ${runs.length} advisory AI reviews in the last 24 hours ran out of time or hit a provider error (${why}). An advisory review never fails a change, so those changes stayed green with nothing reviewed.${refused}${ownReasons}`,
        ...limited,
      ],
    };
  } catch (error) {
    logger.error(
      "Evaluation health: could not count advisory reviews",
      error instanceof Error ? error : undefined,
    );
    return { findings: [], unknown: true };
  }
}

/**
 * A helper's share of native reads that fell back to a clone over the day
 * above which the health check reports it (SI-257): past it, native reads are
 * broken for that helper rather than missing the odd object.
 */
export const NATIVE_FALLBACK_ALERT_SHARE = 0.2;

/** Reads a helper needs in the day before its share counts: a quiet helper's two reads say little. */
export const NATIVE_FALLBACK_MIN_READS = 20;

/**
 * The last day's native reads that fell back to a clone, per helper (SI-257).
 * `counts` is null, with `why`, when they could not be read: Analytics Engine
 * is read through Cloudflare's SQL API, which needs `CLOUDFLARE_ACCOUNT_ID`
 * and a token with Account Analytics Read (`REVIEW_RECONCILE_API_TOKEN`, the
 * one the review spend reconciliation uses). Not knowing is no finding and no
 * clean result either; it is logged.
 */
export async function countNativeReadFallbacks(
  env: Partial<
    Pick<Env, "CLOUDFLARE_ACCOUNT_ID" | "REVIEW_RECONCILE_API_TOKEN" | "STRATUM_ENVIRONMENT">
  >,
  fetcher: typeof fetch = fetch,
): Promise<{
  findings: string[];
  counts: NativeReadCount[] | null;
  why?: string;
  /** True when the counts are configured but could not be read: an open alert stays open. */
  unknown?: true;
}> {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = env.REVIEW_RECONCILE_API_TOKEN?.trim();
  const environment = env.STRATUM_ENVIRONMENT?.trim();
  if (!accountId || !apiToken || !environment) {
    const missing = [
      accountId ? null : "CLOUDFLARE_ACCOUNT_ID",
      apiToken ? null : "REVIEW_RECONCILE_API_TOKEN",
      environment ? null : "STRATUM_ENVIRONMENT",
    ].filter((name): name is string => name !== null);
    return { findings: [], counts: null, why: `not configured: ${missing.join(", ")} unset` };
  }
  const read = await nativeReadCounts({ accountId, apiToken, environment }, fetcher);
  // Configured but unread: the check can't say native reads are healthy, so
  // an alert this finding raised is not resolved on a day it can't see them.
  // Unconfigured is different: the instance doesn't count them at all.
  if (!read.ok) return { findings: [], counts: null, why: read.why, unknown: true };
  const findings = read.counts
    .filter(
      ({ reads, fallbacks }) =>
        reads >= NATIVE_FALLBACK_MIN_READS && fallbacks > reads * NATIVE_FALLBACK_ALERT_SHARE,
    )
    .map(({ helper, reads, fallbacks, reasons }) => {
      const why = Object.entries(reasons)
        .filter(([, n]) => (n ?? 0) > 0)
        .map(([reason, n]) => `${n} ${reason.replace("_", " ")}`)
        .join(", ");
      return `Native \`${helper}\` reads fell back to a clone on ${fallbacks} of ${reads} reads in the last 24 hours (${Math.round((fallbacks / reads) * 100)}%${why ? `: ${why}` : ""}). Each fallback holds a clone in memory, so native reads are probably broken for this helper.`;
    });
  return { findings, counts: read.counts };
}

/** The heading the Artifacts operations section is logged under (SI-357). */
export const ARTIFACTS_OPS_HEADING = "Artifacts operations (last 24 hours)";

/**
 * The last day's Artifacts operations by kind (SI-357), read the way the
 * native read counts are: `counts` is null, with `why`, when unconfigured
 * (skipped) or unreadable (unknown). Neither is a finding: the section only
 * reports.
 */
export async function readArtifactsOps(
  env: Partial<
    Pick<Env, "CLOUDFLARE_ACCOUNT_ID" | "REVIEW_RECONCILE_API_TOKEN" | "STRATUM_ENVIRONMENT">
  >,
  fetcher: typeof fetch = fetch,
): Promise<{ counts: ArtifactsOpCount[] | null; why?: string; unknown?: true }> {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = env.REVIEW_RECONCILE_API_TOKEN?.trim();
  const environment = env.STRATUM_ENVIRONMENT?.trim();
  if (!accountId || !apiToken || !environment) {
    const missing = [
      accountId ? null : "CLOUDFLARE_ACCOUNT_ID",
      apiToken ? null : "REVIEW_RECONCILE_API_TOKEN",
      environment ? null : "STRATUM_ENVIRONMENT",
    ].filter((name): name is string => name !== null);
    return { counts: null, why: `skipped, not configured: ${missing.join(", ")} unset` };
  }
  const read = await artifactsOpCounts({ accountId, apiToken, environment }, fetcher);
  if (!read.ok) return { counts: null, why: `unknown, ${read.why}`, unknown: true };
  return { counts: read.counts };
}

function formatOps(n: number): string {
  return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/** The pricing the projection assumes, printed beside it. */
export function artifactsPricingAssumptions(): string {
  const w = ARTIFACTS_OP_WEIGHTS;
  return [
    `${formatOps(ARTIFACTS_INCLUDED_OPS_PER_MONTH)} operations included per month`,
    `then $${ARTIFACTS_USD_PER_1000_OPS.toFixed(2)} per 1,000`,
    `reads of files, trees, commits and logs count 1/${Math.round(1 / w["content-read"])}`,
    `token create and revoke count 1/${Math.round(1 / w["token-mint"])}`,
    `listRefs counts ${w["list-refs"]} (not on the pricing page)`,
    "creates, forks, deletes, pulls and pushes count 1",
    "failed calls are counted as billed",
  ].join("; ");
}

/**
 * The Artifacts operations section of the daily report (SI-357): the heading,
 * one line per kind (calls, failed calls, billed operations), the billed
 * total, and the 30-day projection with its assumptions. The projection is the
 * day's billed operations times 30, less the included 10,000, at $0.15 per
 * 1,000, and never below zero.
 */
export function artifactsOpsReport(counts: ArtifactsOpCount[] | null, why?: string): string {
  if (counts === null) return [ARTIFACTS_OPS_HEADING, `- ${why ?? "unknown"}`].join("\n");
  const billed = counts.reduce((sum, count) => sum + count.billed, 0);
  const calls = counts.reduce((sum, count) => sum + count.calls, 0);
  const usd = projectArtifactsMonthlyUsd(billed);
  return [
    ARTIFACTS_OPS_HEADING,
    ...(counts.length === 0
      ? ["- no operations counted"]
      : counts.map(
          (count) =>
            `- ${count.kind}: ${formatOps(count.calls)} calls${count.errors > 0 ? ` (${formatOps(count.errors)} failed)` : ""}, ${formatOps(count.billed)} billed`,
        )),
    `- Total: ${formatOps(calls)} calls, ${formatOps(billed)} billed operations`,
    `- 30-day projection: $${usd.toFixed(2)} (${formatOps(billed)} x 30 = ${formatOps(billed * 30)} billed operations a month)`,
    `- Assumptions: ${artifactsPricingAssumptions()}`,
  ].join("\n");
}

/** The day's native read counts as one log field: `helper fallbacks/reads`, comma separated. */
function nativeReadSummary(counts: NativeReadCount[]): string {
  return counts.map(({ helper, reads, fallbacks }) => `${helper} ${fallbacks}/${reads}`).join(", ");
}

function alertBody(
  findings: string[],
  model: string,
  time: string | undefined,
  found: { blocking: boolean; advisory: boolean; extraModels?: string[]; nativeReads?: boolean },
): string {
  return [
    "Stratum's daily evaluation health check found a problem.",
    "",
    ...findings.map((finding) => `- ${finding}`),
    "",
    ...(found.blocking
      ? [
          "Evaluation fails closed, so while this lasts, affected changes are marked as needing changes whatever their content.",
          "",
        ]
      : []),
    "Where to look:",
    `- The canary reviews with \`${model}\`${time === undefined ? "" : ` (${time})`}. Workers AI retires models; check its deprecation notices at https://developers.cloudflare.com/changelog/product/workers-ai/`,
    ...(found.extraModels !== undefined && found.extraModels.length > 0
      ? [
          `- A finding that starts with another model's name comes from \`CANARY_EXTRA_MODELS\`, which checks the models projects review with: ${found.extraModels.map((m) => `\`${m}\``).join(", ")}. Look at that model's provider, and the AI Gateway logs for calls tagged \`stratum_source: canary\`.`,
        ]
      : []),
    "- The `stratum-evaluations` queue consumer in the Worker's logs, for runs ending in `exceededMemory` or `exceededCpu`.",
    ...(found.nativeReads
      ? [
          "- For native reads that fell back: the `Artifacts native read failed` warnings in the Worker's logs, which name the helper and the error. A clone fallback still gives the right answer, but uses far more memory.",
        ]
      : []),
    ...(found.advisory
      ? [
          "- For advisory reviews that ran out of time: the `llm` entry's `timeoutMs` and `maxOutputTokens` in the project's policy. A large change is reviewed in parts, and each part has the whole timeout. For provider errors: the project's provider key, or the instance's AI binding.",
        ]
      : []),
    "",
    "This issue was opened automatically and closes itself when the check passes again.",
  ].join("\n");
}

/**
 * The scheduled job. Never rejects: a health check that throws takes nothing
 * down with it, but it also must not look like a finding.
 */
export async function runEvaluationHealthCheck(
  env: Pick<Env, "AI" | "REVIEW_AI_GATEWAY_ID" | "STRATUM_ENVIRONMENT"> &
    Partial<
      Pick<
        Env,
        "CANARY_EXTRA_MODELS" | "ASYNC_REVIEW" | "ASYNC_REVIEW_TIMEOUT_MS" | "LLM_PROVIDERS"
      >
    > &
    Partial<Pick<Env, "CLOUDFLARE_ACCOUNT_ID" | "REVIEW_RECONCILE_API_TOKEN">> &
    OpsAlertEnv,
  logger: Logger,
  now: Date = new Date(),
): Promise<{
  findings: string[];
  canarySkipped: boolean;
  queueWait: QueueWaitStats | null;
  alert: OpsAlertOutcome | { status: "unchanged"; why: string };
}> {
  const canary = await runEvaluationCanary(env, logger, now);
  const counted = await countEvaluationFailures(env, logger, now);
  const advisory = await countUnfinishedAdvisoryReviews(env, logger, now);
  const queueWait = await dailyQueueWaitSummary(env, logger, now);
  const nativeReads = await countNativeReadFallbacks(env);
  const artifactsOps = await readArtifactsOps(env);
  const blocking = [...(canary.skipped ? [] : canary.findings), ...counted.findings];
  const findings = [...blocking, ...advisory.findings, ...nativeReads.findings];
  // The time the canary's own model was given, so the alert says what a
  // timeout finding was measured against.
  const canaryTime =
    !canary.skipped && canary.findings.length > 0
      ? (await canaryPath(CANARY_MODEL, env)).label
      : undefined;

  // With nothing found but a count that couldn't read its runs, the check
  // can't say evaluation is healthy, so an open alert stays open.
  const alert =
    findings.length > 0
      ? await raiseOpsAlert(env, logger, {
          title: EVALUATION_HEALTH_ALERT_TITLE,
          body: alertBody(findings, CANARY_MODEL, canaryTime, {
            blocking: blocking.length > 0,
            advisory: advisory.findings.length > 0,
            ...(!canary.skipped && canary.failingModels !== undefined
              ? { extraModels: canary.failingModels }
              : {}),
            nativeReads: nativeReads.findings.length > 0,
          }),
        })
      : counted.unknown || advisory.unknown
        ? { status: "unchanged" as const, why: "a count could not read its runs" }
        : nativeReads.unknown
          ? { status: "unchanged" as const, why: "the native read counts could not be read" }
          : !canary.skipped && canary.modelsUnknown === true
            ? { status: "unchanged" as const, why: "the review models in use could not be read" }
            : await resolveOpsAlert(env, logger, EVALUATION_HEALTH_ALERT_TITLE);

  logger.info("Evaluation health check finished", {
    findings: findings.length,
    canarySkipped: canary.skipped,
    alert: alert.status,
    ...(queueWait !== null
      ? {
          queueWaitRuns: queueWait.runs,
          queueWaitP50Ms: queueWait.p50Ms,
          queueWaitP95Ms: queueWait.p95Ms,
        }
      : {}),
    ...(nativeReads.counts !== null
      ? {
          nativeReads: nativeReads.counts.reduce((sum, { reads }) => sum + reads, 0),
          nativeReadFallbacks: nativeReads.counts.reduce(
            (sum, { fallbacks }) => sum + fallbacks,
            0,
          ),
          nativeReadsByHelper: nativeReadSummary(nativeReads.counts),
        }
      : { nativeReadsUnknown: nativeReads.why ?? "unknown" }),
  });
  // Its own section, never an alert: what Artifacts would bill for a month like today.
  const artifactsBilled = artifactsOps.counts?.reduce((sum, count) => sum + count.billed, 0);
  logger.info(ARTIFACTS_OPS_HEADING, {
    report: artifactsOpsReport(artifactsOps.counts, artifactsOps.why),
    ...(artifactsBilled !== undefined
      ? {
          artifactsBilledOps: Math.round(artifactsBilled * 100) / 100,
          artifactsProjectedUsd30d:
            Math.round(projectArtifactsMonthlyUsd(artifactsBilled) * 100) / 100,
        }
      : { artifactsOpsUnknown: artifactsOps.why ?? "unknown" }),
  });
  return { findings, canarySkipped: canary.skipped, queueWait, alert };
}

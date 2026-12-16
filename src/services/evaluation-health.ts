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
 *   default model, reviews one diff that should pass and one that should not.
 *   Catches a retired model, a changed response format, a model too slow for
 *   the timeout, and a model that has stopped telling the two apart — before a
 *   user meets any of them.
 * - **Failure counts over the last day**, from real runs. Catches what the
 *   canary cannot see, such as runs that never report back.
 * - **Queue wait** (SI-122): the last day's p50 and p95 wait between a run
 *   being requested and a consumer picking it up, logged with the result. The
 *   alert on it runs hourly; see `evaluation-queue-health.ts`.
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
import { LLMEvaluator } from "../evaluation/llm-evaluator";
import { WorkersAiProvider, gatewayZdrEnabled, operatorGateway } from "../evaluation/llm-provider";
import { type ReviewCase, reviewCase } from "../evaluation/review-eval";
import type { EvalPolicy } from "../evaluation/types";
import { parseOutcome } from "../storage/eval-runs";
import type { Env } from "../types";
import type { Logger } from "../utils/logger";
import { type QueueWaitStats, dailyQueueWaitSummary } from "./evaluation-queue-health";
import {
  type OpsAlertEnv,
  type OpsAlertOutcome,
  raiseOpsAlert,
  resolveOpsAlert,
} from "./ops-alerts";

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
 * to GPT-5.6 Luna (SI-256), and a daily check of Luna is a new running cost
 * that waits on its own decision (SI-255).
 */
export const CANARY_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";

const CANARY_POLICY: EvalPolicy = { evaluators: [{ type: "llm", model: CANARY_MODEL }] };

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
): Promise<string | null> {
  const result = await reviewCase(evaluator, testCase, CANARY_POLICY, logger);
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
  env: Pick<Env, "AI" | "AI_GATEWAY_ZDR" | "REVIEW_AI_GATEWAY_ID" | "STRATUM_ENVIRONMENT">,
  logger: Logger,
): Promise<{ skipped: true } | { skipped: false; findings: string[] }> {
  if (!env.AI) return { skipped: true };
  // Through the operator's gateway, like every review call, so its spend
  // limit and logs see the canary too.
  const evaluator = new LLMEvaluator(
    new WorkersAiProvider(env.AI, {
      ...operatorGateway(
        env.REVIEW_AI_GATEWAY_ID,
        { stratum_source: "canary" },
        env.STRATUM_ENVIRONMENT,
      ),
      zeroDataRetention: gatewayZdrEnabled(env.AI_GATEWAY_ZDR),
    }),
  );

  const findings: string[] = [];
  for (const testCase of CANARY_CASES) {
    const first = await attemptCanaryCase(evaluator, testCase, logger);
    if (first === null) continue;
    const second = await attemptCanaryCase(evaluator, testCase, logger);
    if (second !== null) findings.push(second);
  }
  return { skipped: false, findings };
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

function alertBody(
  findings: string[],
  model: string,
  found: { blocking: boolean; advisory: boolean },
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
    `- The canary reviews with \`${model}\`. Workers AI retires models; check its deprecation notices at https://developers.cloudflare.com/changelog/product/workers-ai/`,
    "- The `stratum-evaluations` queue consumer in the Worker's logs, for runs ending in `exceededMemory` or `exceededCpu`.",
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
  env: Pick<Env, "AI" | "REVIEW_AI_GATEWAY_ID" | "STRATUM_ENVIRONMENT"> & OpsAlertEnv,
  logger: Logger,
  now: Date = new Date(),
): Promise<{
  findings: string[];
  canarySkipped: boolean;
  queueWait: QueueWaitStats | null;
  alert: OpsAlertOutcome | { status: "unchanged"; why: string };
}> {
  const canary = await runEvaluationCanary(env, logger);
  const counted = await countEvaluationFailures(env, logger, now);
  const advisory = await countUnfinishedAdvisoryReviews(env, logger, now);
  const queueWait = await dailyQueueWaitSummary(env, logger, now);
  const blocking = [...(canary.skipped ? [] : canary.findings), ...counted.findings];
  const findings = [...blocking, ...advisory.findings];

  // With nothing found but a count that couldn't read its runs, the check
  // can't say evaluation is healthy, so an open alert stays open.
  const alert =
    findings.length > 0
      ? await raiseOpsAlert(env, logger, {
          title: EVALUATION_HEALTH_ALERT_TITLE,
          body: alertBody(findings, CANARY_MODEL, {
            blocking: blocking.length > 0,
            advisory: advisory.findings.length > 0,
          }),
        })
      : counted.unknown || advisory.unknown
        ? { status: "unchanged" as const, why: "a count could not read its runs" }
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
  });
  return { findings, canarySkipped: canary.skipped, queueWait, alert };
}

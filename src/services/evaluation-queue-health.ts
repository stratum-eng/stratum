/**
 * Evaluation queue wait (SI-122): how long runs sit on `stratum-evaluations`
 * before a consumer picks them up, and an alert when that gets long.
 *
 * The queue consumer records each run's wait (`evaluation_queue_waits`). Two
 * readers:
 *
 * - **The queue-wait check**, hourly. Over the last hour, when
 *   at least {@link QUEUE_WAIT_MIN_RUNS} runs started and their p95 wait passed
 *   {@link QUEUE_WAIT_ALERT_MS}, it raises an ops alert. It closes the alert
 *   once the hour's p95 is back under {@link QUEUE_WAIT_CLEAR_MS}, or no run
 *   started at all; in between it leaves the alert as it is, so a p95 hovering
 *   near the line does not open and close an issue every hour.
 * - **The daily evaluation health check**, which logs the last day's p50 and
 *   p95 and prunes rows past {@link QUEUE_WAIT_RETENTION_DAYS}.
 *
 * The usual cause of a long wait is too few consumer slots for the volume:
 * `max_concurrency` on the `stratum-evaluations` consumer in `wrangler.toml`,
 * which may be raised only with the memory math its comment gives.
 */
import { listQueueWaitsSince, purgeQueueWaitsBefore } from "../storage/evaluation-queue-waits";
import type { Logger } from "../utils/logger";
import {
  type OpsAlertEnv,
  type OpsAlertOutcome,
  raiseOpsAlert,
  resolveOpsAlert,
} from "./ops-alerts";

export const QUEUE_WAIT_ALERT_TITLE = "Evaluations are waiting too long on the queue";

/** p95 wait over the last hour that raises the alert. */
export const QUEUE_WAIT_ALERT_MS = 10 * 60_000;
/** p95 wait over the last hour under which an open alert closes. */
export const QUEUE_WAIT_CLEAR_MS = 5 * 60_000;
/**
 * Runs that must have started in the hour before a high p95 counts. With
 * fewer, one slow run is the whole p95, and that is not a capacity problem.
 */
export const QUEUE_WAIT_MIN_RUNS = 5;
/** How long a pickup row is kept. */
export const QUEUE_WAIT_RETENTION_DAYS = 14;

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

export interface QueueWaitStats {
  runs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

/**
 * Nearest-rank percentile of `values` (0 < p <= 100). Nearest-rank, not
 * interpolated, so a percentile is always a wait some run really had.
 */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] as number;
}

export function queueWaitStats(waits: readonly number[]): QueueWaitStats {
  return {
    runs: waits.length,
    p50Ms: percentile(waits, 50),
    p95Ms: percentile(waits, 95),
    maxMs: waits.length === 0 ? 0 : Math.max(...waits),
  };
}

/** Minutes, rounded to one decimal, for people to read. */
function minutes(ms: number): string {
  const value = Math.round(ms / 6_000) / 10;
  return `${value} minute${value === 1 ? "" : "s"}`;
}

/** Read the waits of runs started since `since`; null when the read failed. */
async function statsSince(
  env: Pick<OpsAlertEnv, "DB">,
  logger: Logger,
  since: Date,
): Promise<QueueWaitStats | null> {
  const rows = await listQueueWaitsSince(env.DB, logger, since);
  if (!rows.success) return null;
  return queueWaitStats(rows.data.map((row) => row.waitMs));
}

function alertBody(stats: QueueWaitStats): string {
  return [
    "Evaluation runs are waiting a long time on the `stratum-evaluations` queue before a consumer picks them up.",
    "",
    `- In the last hour ${stats.runs} runs started. Half waited ${minutes(stats.p50Ms)} or less, 95% waited ${minutes(stats.p95Ms)} or less, and the longest waited ${minutes(stats.maxMs)}.`,
    `- The alert threshold is a p95 wait over ${minutes(QUEUE_WAIT_ALERT_MS)} across at least ${QUEUE_WAIT_MIN_RUNS} runs in an hour.`,
    "",
    "Where to look:",
    "- The consumer's slots: `max_concurrency` on the `stratum-evaluations` consumer in `wrangler.toml`. Raise it only with the memory math in the comment above it; two runs at once in one isolate was the limit while evaluations still cloned.",
    "- The Worker's logs for `Evaluation run started` lines (each carries `queueWaitMs`) and for runs ending in `exceededMemory` or `exceededCpu`, which retry and hold a slot longer.",
    "- Whether the AI review runs on its own queue (`ASYNC_REVIEW`), so a review never holds an evaluation slot while it waits on the model.",
    "",
    `This issue was opened automatically and closes itself once the hour's p95 wait is under ${minutes(QUEUE_WAIT_CLEAR_MS)}.`,
  ].join("\n");
}

/**
 * The hourly check. Never rejects; a failed read leaves an open alert as it
 * is, since it says nothing about the queue either way.
 */
export async function runQueueWaitCheck(
  env: OpsAlertEnv,
  logger: Logger,
  now: Date = new Date(),
): Promise<{
  stats: QueueWaitStats | null;
  alert: OpsAlertOutcome | { status: "unchanged"; why: string };
}> {
  const stats = await statsSince(env, logger, new Date(now.getTime() - HOUR_MS));
  let alert: OpsAlertOutcome | { status: "unchanged"; why: string };
  if (stats === null) {
    alert = { status: "unchanged", why: "the waits could not be read" };
  } else if (stats.runs >= QUEUE_WAIT_MIN_RUNS && stats.p95Ms > QUEUE_WAIT_ALERT_MS) {
    alert = await raiseOpsAlert(env, logger, {
      title: QUEUE_WAIT_ALERT_TITLE,
      body: alertBody(stats),
    });
  } else if (stats.runs === 0 || stats.p95Ms < QUEUE_WAIT_CLEAR_MS) {
    alert = await resolveOpsAlert(env, logger, QUEUE_WAIT_ALERT_TITLE);
  } else {
    alert = { status: "unchanged", why: "between the clear and alert thresholds" };
  }
  if (stats !== null && stats.runs > 0) {
    logger.info("Evaluation queue wait, last hour", {
      runs: stats.runs,
      p50Ms: stats.p50Ms,
      p95Ms: stats.p95Ms,
      maxMs: stats.maxMs,
      alert: alert.status,
    });
  }
  return { stats, alert };
}

/**
 * The daily part, run by the evaluation health check: the last day's p50 and
 * p95, and pruning of old rows. Null stats when the read failed.
 */
export async function dailyQueueWaitSummary(
  env: Pick<OpsAlertEnv, "DB">,
  logger: Logger,
  now: Date,
): Promise<QueueWaitStats | null> {
  const stats = await statsSince(env, logger, new Date(now.getTime() - DAY_MS));
  await purgeQueueWaitsBefore(
    env.DB,
    logger,
    new Date(now.getTime() - QUEUE_WAIT_RETENTION_DAYS * DAY_MS),
  );
  return stats;
}

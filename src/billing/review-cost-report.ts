/**
 * Weekly report of what platform-paid AI review cost per review (SI-38).
 *
 * The acceptance bar for Stratum Review's cost is a median under $0.06 per
 * review on real changes, reported weekly, so models can be compared on what
 * they cost as well as on what they find. Every evaluator run already carries
 * what its review cost (`eval_runs.usd_micros`, migration 089) and which model
 * it called (`eval_runs.llm_model`, migration 094); this reads the last full
 * UTC week of `llm` runs and posts the figures as a comment on one standing
 * issue in `OPS_ALERT_PROJECT`, mailed to `OPS_ALERT_EMAIL` as well.
 *
 * It runs from the daily 06:00 housekeeping cron and does its work on Mondays
 * only, covering Monday to Sunday just ended. A week already posted is not
 * posted again, so a cron that fires twice is harmless.
 *
 * What it counts: runs with a dollar figure, which is platform-paid review only.
 * Review on a project's own key (BYOK) is on that project's bill and carries no
 * dollars, so it is not in these figures. A run that needed no model call (a
 * change that touches only generated or ignored files, such as a lockfile)
 * costs $0 and is counted on its own line, not in the median, so cheap skips do
 * not flatter the cost of a real review. So is a run refused or failed before
 * any model call (a budget refusal, for one): it is not a review either. The
 * two are told apart by the review coverage a skip records and a refusal
 * does not (`eval_runs.review`).
 *
 * It also counts the findings people marked Useful or Wrong on the change page
 * or through the API during the week (SI-263), per model and with the
 * verifier pass on or off, which is review precision measured on real changes.
 */
import { type OpsAlertEnv, type OpsReportOutcome, postOpsReport } from "../services/ops-alerts";
import { countFindingFeedback, type FeedbackCounts } from "../storage/review-feedback";
import type { Logger } from "../utils/logger";
import { dayPeriod } from "./review-budget";

export const REVIEW_COST_REPORT_TITLE = "Weekly AI review cost";

/** The launch bar for the median cost of one review (SI-38). */
export const TARGET_MEDIAN_USD = 0.06;

/** Runs read for one week. Far above a week's reviews; a bound, not a sample. */
const MAX_ROWS = 50_000;

const MICROS_PER_USD = 1_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The last full Monday-to-Sunday UTC week, when `now` falls on a Monday. */
export function reportWeek(now: Date): { start: string; end: string; last: string } | null {
  if (now.getUTCDay() !== 1) return null;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return {
    start: dayPeriod(new Date(today - 7 * DAY_MS)),
    /** Exclusive: the Monday the report runs on. */
    end: dayPeriod(new Date(today)),
    last: dayPeriod(new Date(today - DAY_MS)),
  };
}

export interface ReviewCostRow {
  usd_micros: number;
  llm_tokens: number | null;
  llm_model: string | null;
  /** 1 when the run recorded what its review covered (a completed review or a skip). */
  has_review: number;
  /** What the review covered (SI-36): `full` or `incremental`; null when it recorded none. */
  scope?: string | null;
  /** The change the review was of, for reviews per change (SI-145). */
  change_id?: string | null;
}

/**
 * Platform-paid AI review runs between `start` (inclusive) and `end`
 * (exclusive), as `YYYY-MM-DD`. `ran_at` is stored both as ISO
 * (`2026-12-06T19:45:59.710Z`) and as SQLite's `2026-12-06 19:45:59`; both
 * start with the day, so comparing against bare days is exact for either.
 */
export async function readReviewCosts(
  db: D1Database,
  start: string,
  end: string,
): Promise<ReviewCostRow[]> {
  const rows = await db
    .prepare(
      `SELECT usd_micros, llm_tokens, llm_model, review IS NOT NULL AS has_review,
         json_extract(review, '$.scope') AS scope, change_id FROM eval_runs
       WHERE evaluator_type = 'llm' AND ran_at >= ? AND ran_at < ? AND usd_micros IS NOT NULL
       LIMIT ?`,
    )
    .bind(start, end, MAX_ROWS)
    .all<ReviewCostRow>();
  return rows.results ?? [];
}

export interface CostStats {
  reviews: number;
  medianUsd: number;
  meanUsd: number;
  p90Usd: number;
  totalUsd: number;
}

export interface ReviewCostSummary {
  /** Reviews that called a model. */
  overall: CostStats | null;
  /** Runs that needed no model call: only generated or ignored files changed. */
  skipped: number;
  /** Runs refused or failed before any model call, such as a budget refusal. */
  notRun: number;
  /** Per model, most reviews first. A run from before models were recorded is `null`. */
  byModel: Array<{ model: string | null } & CostStats>;
  /**
   * Of the reviews that called a model, how many read the whole change and how
   * many only the commits since the last review (SI-145), and how many changes
   * they were of. A review that did not finish records no scope and is in neither.
   */
  scopes: { full: number; incremental: number; changes: number };
}

/** Nearest-rank percentile of an ascending list; `p` in 0..1. */
function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil(p * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))] as number;
}

/** The median of an ascending list: the middle one, or the mean of the middle two. */
function median(sorted: readonly number[]): number {
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

function stats(usdMicros: readonly number[]): CostStats {
  const sorted = usdMicros.map((micros) => micros / MICROS_PER_USD).sort((a, b) => a - b);
  const total = sorted.reduce((sum, usd) => sum + usd, 0);
  return {
    reviews: sorted.length,
    medianUsd: median(sorted),
    meanUsd: sorted.length > 0 ? total / sorted.length : 0,
    p90Usd: percentile(sorted, 0.9),
    totalUsd: total,
  };
}

/** No model was called: nothing charged and no tokens recorded. */
function calledNoModel(row: ReviewCostRow): boolean {
  return row.usd_micros === 0 && row.llm_tokens === null;
}

/** A review that needed no model: it called none and still recorded its coverage. */
function isSkip(row: ReviewCostRow): boolean {
  return calledNoModel(row) && row.has_review === 1;
}

export function summarizeReviewCosts(rows: readonly ReviewCostRow[]): ReviewCostSummary {
  const reviewed = rows.filter(
    (row) => Number.isFinite(row.usd_micros) && row.usd_micros >= 0 && !calledNoModel(row),
  );
  const byModel = new Map<string | null, number[]>();
  for (const row of reviewed) {
    const model = row.llm_model?.trim() ? row.llm_model.trim() : null;
    const list = byModel.get(model) ?? [];
    list.push(row.usd_micros);
    byModel.set(model, list);
  }
  return {
    overall: reviewed.length > 0 ? stats(reviewed.map((row) => row.usd_micros)) : null,
    skipped: rows.filter(isSkip).length,
    notRun: rows.filter((row) => calledNoModel(row) && row.has_review !== 1).length,
    byModel: [...byModel.entries()]
      .map(([model, micros]) => ({ model, ...stats(micros) }))
      .sort((a, b) => b.reviews - a.reviews || (a.model ?? "").localeCompare(b.model ?? "")),
    scopes: {
      full: reviewed.filter((row) => row.scope === "full").length,
      incremental: reviewed.filter((row) => row.scope === "incremental").length,
      changes: new Set(reviewed.flatMap((row) => (row.change_id ? [row.change_id] : []))).size,
    },
  };
}

/** Dollars with the precision a review's cost needs: a fraction of a cent must not read as $0.00. */
export function formatReviewDollars(usd: number): string {
  return `$${usd > 0 && usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;
}

const COUNT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** The report's heading for a week: also how a repeat is recognised. */
export function reportHeading(week: { start: string; last: string }): string {
  return `**AI review cost, ${week.start} to ${week.last} (UTC)**`;
}

/**
 * The lines on findings marked Useful or Wrong (SI-263): one table per model
 * and verifier setting. `null` is a count that could not be read.
 */
export function feedbackLines(feedback: FeedbackCounts | null | undefined): string[] {
  if (feedback === undefined) return [];
  if (feedback === null) {
    return ["", "- **Findings marked by reviewers:** could not be read this week"];
  }
  const useful = feedback.rows.reduce((sum, row) => sum + row.useful, 0);
  const wrong = feedback.rows.reduce((sum, row) => sum + row.wrong, 0);
  const partial = feedback.complete ? "" : " (more votes than one count reads; these are a part)";
  if (useful + wrong === 0) {
    return ["", "- **Findings marked by reviewers:** none this week"];
  }
  return [
    "",
    `- **Findings marked by reviewers:** ${COUNT.format(useful)} useful, ${COUNT.format(wrong)} wrong${partial}`,
    "",
    "| Model | Verifier | Useful | Wrong | Share wrong |",
    "|---|---|---:|---:|---:|",
    ...feedback.rows.map((row) => {
      const total = row.useful + row.wrong;
      const share = total > 0 ? `${Math.round((row.wrong / total) * 100)}%` : "—";
      const model = row.model === null ? "Not recorded" : `\`${row.model.replace(/[|`]/g, "")}\``;
      return `| ${model} | ${row.verify ? "on" : "off"} | ${COUNT.format(row.useful)} | ${COUNT.format(row.wrong)} | ${share} |`;
    }),
  ];
}

export function reportBody(summary: ReviewCostSummary, feedback?: FeedbackCounts | null): string {
  const lines: string[] = [];
  const { overall } = summary;
  if (overall === null) {
    lines.push("No platform-paid AI review called a model this week.");
  } else {
    const verdict =
      overall.medianUsd < TARGET_MEDIAN_USD
        ? `under the ${formatReviewDollars(TARGET_MEDIAN_USD)} target`
        : `over the ${formatReviewDollars(TARGET_MEDIAN_USD)} target`;
    lines.push(
      `- **Median per review:** ${formatReviewDollars(overall.medianUsd)}, ${verdict}`,
      `- **Reviews that called a model:** ${COUNT.format(overall.reviews)}`,
      `- **Mean:** ${formatReviewDollars(overall.meanUsd)}, 90th percentile ${formatReviewDollars(overall.p90Usd)}, total ${formatReviewDollars(overall.totalUsd)}`,
    );
    const { full, incremental, changes } = summary.scopes;
    if (changes > 0) {
      const perChange = Math.round((overall.reviews / changes) * 10) / 10;
      lines.push(
        `- **Reviews per change:** ${perChange} over ${COUNT.format(changes)} ${changes === 1 ? "change" : "changes"}; ${COUNT.format(full)} read the whole change, ${COUNT.format(incremental)} only the new commits`,
      );
    }
  }
  if (summary.skipped > 0) {
    lines.push(
      `- **Skipped with no model call:** ${COUNT.format(summary.skipped)} (only generated or ignored files changed), not in the figures above`,
    );
  }
  if (summary.notRun > 0) {
    lines.push(
      `- **Not run:** ${COUNT.format(summary.notRun)} refused or failed before any model call (a budget refusal, for one), not in the figures above`,
    );
  }
  if (summary.byModel.length > 0) {
    lines.push(
      "",
      "| Model | Reviews | Median | Mean | 90th percentile | Total |",
      "|---|---:|---:|---:|---:|---:|",
      ...summary.byModel.map(
        (row) =>
          `| ${row.model === null ? "Not recorded" : `\`${row.model.replace(/[|`]/g, "")}\``} | ${COUNT.format(row.reviews)} | ${formatReviewDollars(row.medianUsd)} | ${formatReviewDollars(row.meanUsd)} | ${formatReviewDollars(row.p90Usd)} | ${formatReviewDollars(row.totalUsd)} |`,
      ),
    );
  }
  lines.push(...feedbackLines(feedback));
  lines.push(
    "",
    "Platform-paid AI review only: review on a project's own provider key carries no dollar figure and is not counted. Dollars are what the review budgets were charged, cached input at its rate. \"Not recorded\" is a review from before the model was stored with it. Marked findings count every review, platform-paid or on a project's own key, by when the mark was made.",
  );
  return lines.join("\n");
}

const DESCRIPTION = [
  "One comment a week, each Monday, with what platform-paid AI review cost per review over the week just ended (Monday to Sunday, UTC): the median against the $0.06 target, the mean, the 90th percentile and the total, overall and per model. Reviews that needed no model call are counted separately. The findings people marked useful or wrong that week are counted per model, with the verifier pass on or off.",
  "",
  "Posted by the daily housekeeping job (`review-cost-report`, src/billing/review-cost-report.ts). Leave this issue open: the next report is added to it. Closing it starts a new one.",
].join("\n");

export type ReviewCostReportOutcome =
  | { status: "skipped"; why: string }
  | { status: "failed"; why: string }
  | { status: "reported"; week: string; summary: ReviewCostSummary; post: OpsReportOutcome };

/**
 * On a Monday, report last week's AI review cost. Never throws: a scheduled
 * job's failure is logged, and nothing else depends on this report.
 */
export async function reportReviewCost(
  env: OpsAlertEnv,
  logger: Logger,
  now: Date = new Date(),
): Promise<ReviewCostReportOutcome> {
  const week = reportWeek(now);
  if (week === null) return { status: "skipped", why: "reports run on Mondays (UTC)" };

  let rows: ReviewCostRow[];
  try {
    rows = await readReviewCosts(env.DB, week.start, week.end);
  } catch (error) {
    const why = `review costs unreadable: ${error instanceof Error ? error.message : String(error)}`;
    logger.error("Weekly AI review cost report failed", undefined, { week: week.start, why });
    return { status: "failed", why };
  }

  const summary = summarizeReviewCosts(rows);
  let feedback: FeedbackCounts | null;
  try {
    feedback = await countFindingFeedback(env.STATE, week.start, week.end);
  } catch (error) {
    feedback = null;
    logger.warn("Marked review findings could not be counted", {
      week: week.start,
      why: error instanceof Error ? error.message : String(error),
    });
  }
  logger.info("Weekly AI review cost", {
    event: "review_cost_weekly",
    week: week.start,
    reviews: summary.overall?.reviews ?? 0,
    skipped: summary.skipped,
    notRun: summary.notRun,
    medianUsd: summary.overall ? Number(summary.overall.medianUsd.toFixed(6)) : null,
    totalUsd: summary.overall ? Number(summary.overall.totalUsd.toFixed(4)) : 0,
  });

  try {
    const post = await postOpsReport(env, logger, {
      title: REVIEW_COST_REPORT_TITLE,
      description: DESCRIPTION,
      heading: reportHeading(week),
      body: reportBody(summary, feedback),
    });
    if (post.status === "failed") {
      logger.error("Weekly AI review cost report could not be posted", undefined, {
        week: week.start,
        why: post.why,
      });
    }
    return { status: "reported", week: week.start, summary, post };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    logger.error("Weekly AI review cost report could not be posted", undefined, {
      week: week.start,
      why,
    });
    return { status: "failed", why };
  }
}

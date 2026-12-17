/**
 * Where the launch stands (SI-321): the recall bar and the cost bar in one
 * table, so nobody has to read two places to see them.
 *
 *   - Recall, and the eval's cost, come from the newest row of
 *     docs/developer/launch-bar-runs.md (written by `eval:review --record`).
 *   - Production's cost comes from the newest weekly AI review cost report: the
 *     comment the housekeeping job posts each Monday on the standing
 *     "Weekly AI review cost" issue (src/billing/review-cost-report.ts). It is
 *     read through the Stratum API: no endpoint exposes the report's storage
 *     query, and the comment already holds the figures.
 *
 * Every bar is judged again here against tests/review-eval/launch-bar.json, so
 * a moved bar shows at once. The eval's cost is the bar of record only when
 * production has no figure for the eval's model.
 *
 * This module is pure apart from `readProductionCost`, which takes its `fetch`
 * as an argument. The CLI is scripts/launch-bar-status-run.ts.
 */
import { REVIEW_COST_REPORT_TITLE } from "../src/billing/review-cost-report";
import { SYSTEM_AUTHOR_ID } from "../src/storage/issues";
import type { BarOutcome, LaunchBarThresholds } from "../tests/review-eval/launch-bar";
import { LAUNCH_BAR_COLUMNS } from "../tests/review-eval/launch-bar-record";
import { stratumBase } from "./release-stratum";

// ---------------------------------------------------------------------------
// The recorded eval runs

/** One row of launch-bar-runs.md, as far as the bars need it. */
export type RecordedRun = {
  date: string;
  commit: string;
  reviewer: string;
  /** Bar-set recall placed, 0 to 1; undefined when the run had no bar cases. */
  recall: number | undefined;
  /** The recall cell as written, for the table. */
  recallText: string;
  /** False when the run left out bar cases: recall then can't be judged. */
  recallComplete: boolean;
  /** Median dollars per review; undefined when the model has no price. */
  medianDollars: number | undefined;
};

/** A markdown table row's cells, or null when the line is not a row. */
function tableCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|") || trimmed.length < 2) return null;
  return trimmed
    .slice(1, -1)
    .split("|")
    .map((cell) => cell.trim());
}

function isSeparatorRow(cells: readonly string[]): boolean {
  return cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

/** A dollar cell such as `$0.0123`; undefined for "no price" or anything else. */
function dollars(text: string): number | undefined {
  const match = /^\$(\d+(?:\.\d+)?)$/.exec(text.trim());
  return match ? Number(match[1]) : undefined;
}

/**
 * The rows of launch-bar-runs.md, oldest first, read with the column layout
 * launch-bar-record.ts writes. Lines before the table's header, and rows with
 * another number of cells, are not runs.
 */
export function parseLaunchBarRuns(markdown: string): RecordedRun[] {
  const columns = LAUNCH_BAR_COLUMNS as readonly string[];
  const at = (name: (typeof LAUNCH_BAR_COLUMNS)[number]) => columns.indexOf(name);
  const runs: RecordedRun[] = [];
  let inTable = false;
  for (const line of markdown.split(/\r?\n/)) {
    const cells = tableCells(line);
    if (cells === null) continue;
    if (!inTable) {
      inTable = cells.length === columns.length && cells.every((cell, i) => cell === columns[i]);
      continue;
    }
    if (cells.length !== columns.length || isSeparatorRow(cells)) continue;
    const cell = (name: (typeof LAUNCH_BAR_COLUMNS)[number]) => cells[at(name)] ?? "";
    const recallText = cell("Bar recall placed");
    const recallMatch = /^(\d+(?:\.\d+)?)/.exec(recallText);
    runs.push({
      date: cell("Date"),
      commit: cell("Commit"),
      reviewer: cell("Reviewer"),
      recall: recallMatch ? Number(recallMatch[1]) : undefined,
      recallText,
      recallComplete: !/left out/.test(recallText),
      medianDollars: dollars(cell("Median $/review")),
    });
  }
  return runs;
}

// ---------------------------------------------------------------------------
// The weekly AI review cost report

export type ProductionModel = { model: string | null; reviews: number; medianUsd: number };

/** The figures of one weekly report comment. */
export type ProductionCost = {
  week: { start: string; last: string };
  /** Null when no review called a model that week. */
  overall: { medianUsd: number; p90Usd: number | undefined; reviews: number } | null;
  /** Per model, as the report lists them: most reviews first. */
  models: ProductionModel[];
};

const HEADING = /^\*\*AI review cost, (\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2}) \(UTC\)\*\*/;
const NO_REVIEWS = "No platform-paid AI review called a model this week.";
const MODEL_TABLE_HEADER = ["Model", "Reviews", "Median", "Mean", "90th percentile", "Total"];

/** True when the comment opens like a weekly report: how a report is told from other comments. */
export function isCostReportComment(body: string): boolean {
  return HEADING.test(body);
}

function count(text: string): number | undefined {
  const value = Number(text.replace(/,/g, ""));
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The model table's rows, from the format `reportBody` writes. */
function modelRows(body: string): ProductionModel[] {
  const rows: ProductionModel[] = [];
  let inTable = false;
  for (const line of body.split(/\r?\n/)) {
    const cells = tableCells(line);
    if (!inTable) {
      inTable =
        cells !== null &&
        cells.length === MODEL_TABLE_HEADER.length &&
        cells.every((cell, i) => cell === MODEL_TABLE_HEADER[i]);
      continue;
    }
    if (cells === null) break;
    if (isSeparatorRow(cells) || cells.length !== MODEL_TABLE_HEADER.length) continue;
    const [name = "", reviewsText = "", medianText = ""] = cells;
    const reviews = count(reviewsText);
    const medianUsd = dollars(medianText);
    if (reviews === undefined || medianUsd === undefined) continue;
    const model = name === "Not recorded" ? null : name.replace(/`/g, "").trim() || null;
    rows.push({ model, reviews, medianUsd });
  }
  return rows;
}

/**
 * The figures in one weekly report comment, or null when the comment is not a
 * report or its figures can't be read.
 */
export function parseCostReportComment(body: string): ProductionCost | null {
  const heading = HEADING.exec(body);
  if (!heading) return null;
  const week = { start: heading[1] as string, last: heading[2] as string };
  if (body.includes(NO_REVIEWS)) return { week, overall: null, models: [] };

  const median = /^- \*\*Median per review:\*\* \$(\d+(?:\.\d+)?)/m.exec(body);
  const reviews = /^- \*\*Reviews that called a model:\*\* ([\d,]+)/m.exec(body);
  const p90 = /^- \*\*Mean:\*\* \$[\d.]+, 90th percentile \$(\d+(?:\.\d+)?)/m.exec(body);
  const reviewCount = reviews ? count(reviews[1] as string) : undefined;
  if (!median || reviewCount === undefined) return null;
  return {
    week,
    overall: {
      medianUsd: Number(median[1]),
      p90Usd: p90 ? Number(p90[1]) : undefined,
      reviews: reviewCount,
    },
    models: modelRows(body),
  };
}

// ---------------------------------------------------------------------------
// Reading the report through the Stratum API

export type ProductionRead =
  | { status: "read"; issue: number; cost: ProductionCost }
  | { status: "unknown"; why: string };

/**
 * The token in `path`, trimmed. The file must be a regular file that neither
 * its group nor anyone else can read, and hold one token with no spaces in it.
 * Errors name the file, never what is in it.
 */
export function tokenFromFile(
  path: string,
  io: {
    stat: (path: string) => { isFile(): boolean; mode: number };
    read: (path: string) => string;
  },
): string {
  const stat = io.stat(path);
  if (!stat.isFile()) throw new Error(`--token-file ${path} is not a regular file`);
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`--token-file ${path} can be read by others; chmod 600 it first`);
  }
  const token = io.read(path).trim();
  if (token === "") throw new Error(`--token-file ${path} is empty`);
  if (/\s/.test(token))
    throw new Error(`--token-file ${path} must hold one token and nothing else`);
  return token;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Issues with the report's title looked at, newest first: a closed one is replaced by a new one. */
const MAX_REPORT_ISSUES = 3;
/** Comment pages read on one issue: 500 a page is about ten years of Mondays. */
const MAX_COMMENT_PAGES = 5;
const COMMENT_PAGE = 500;
const REQUEST_TIMEOUT_MS = 15_000;

type ApiIssue = { number?: unknown; title?: unknown; authorId?: unknown };
type ApiComment = { authorId?: unknown; body?: unknown };

/**
 * The newest weekly report's figures, read with GET requests only. `token` is
 * sent to `base` and nowhere else: redirects are an error, not followed. The
 * base is checked first by the runner's own rules ({@link stratumBase}: https,
 * no user name or password, no query or fragment), so a caller that skipped
 * that check sends nothing. Never throws; a failure is `unknown` with the
 * reason, which never holds the token or the base.
 */
export async function readProductionCost(options: {
  base: string;
  token: string;
  project: string;
  fetch: FetchLike;
  timeoutMs?: number;
}): Promise<ProductionRead> {
  // Before any request: an empty base would fall back to the default URL, so
  // it is refused here rather than read as production.
  let base: string;
  try {
    if (options.base.trim() === "") throw new Error("STRATUM_URL is empty");
    base = stratumBase(options.base);
  } catch (error) {
    return { status: "unknown", why: error instanceof Error ? error.message : String(error) };
  }
  const [namespace, slug, ...rest] = options.project.split("/");
  if (!namespace?.startsWith("@") || !slug || rest.length > 0) {
    return { status: "unknown", why: `project must be @namespace/slug, not ${options.project}` };
  }
  const projectPath = `/api/projects/${encodeURIComponent(namespace)}/${encodeURIComponent(slug)}`;

  const get = async <T>(path: string): Promise<T> => {
    let response: Response;
    try {
      response = await options.fetch(`${base}${path}`, {
        method: "GET",
        redirect: "error",
        headers: { Authorization: `Bearer ${options.token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(`GET ${path} failed: ${describeFetchError(error)}`);
    }
    if (!response.ok) throw new Error(`GET ${path} answered ${response.status}`);
    try {
      return (await response.json()) as T;
    } catch {
      throw new Error(`GET ${path} did not answer JSON`);
    }
  };

  try {
    const listed = await get<{ issues?: ApiIssue[] }>(
      `${projectPath}/issues?q=${encodeURIComponent(REVIEW_COST_REPORT_TITLE)}&limit=100`,
    );
    const issues = (Array.isArray(listed.issues) ? listed.issues : [])
      .filter(
        (issue): issue is { number: number; title: string; authorId: string } =>
          issue.title === REVIEW_COST_REPORT_TITLE &&
          issue.authorId === SYSTEM_AUTHOR_ID &&
          typeof issue.number === "number" &&
          Number.isSafeInteger(issue.number),
      )
      .sort((a, b) => b.number - a.number)
      .slice(0, MAX_REPORT_ISSUES);
    if (issues.length === 0) {
      return {
        status: "unknown",
        why: `no "${REVIEW_COST_REPORT_TITLE}" issue in ${options.project}`,
      };
    }

    for (const issue of issues) {
      const reports: string[] = [];
      for (let page = 0; page < MAX_COMMENT_PAGES; page++) {
        const read = await get<{ comments?: ApiComment[] }>(
          `${projectPath}/issues/${issue.number}/comments?limit=${COMMENT_PAGE}&offset=${page * COMMENT_PAGE}`,
        );
        const comments = Array.isArray(read.comments) ? read.comments : [];
        for (const comment of comments) {
          // Anyone who can read the project can comment, so only the job's own
          // comments count as reports.
          if (comment.authorId !== SYSTEM_AUTHOR_ID || typeof comment.body !== "string") continue;
          if (isCostReportComment(comment.body)) reports.push(comment.body);
        }
        if (comments.length < COMMENT_PAGE) break;
      }
      const latest = reports.at(-1);
      if (latest === undefined) continue;
      const cost = parseCostReportComment(latest);
      if (cost === null) {
        return {
          status: "unknown",
          why: `the newest report on issue #${issue.number} could not be read`,
        };
      }
      return { status: "read", issue: issue.number, cost };
    }
    return { status: "unknown", why: "no weekly report has been posted yet" };
  } catch (error) {
    return { status: "unknown", why: error instanceof Error ? error.message : String(error) };
  }
}

/** A fetch failure's message and cause, which name what went wrong and never the request's headers. */
function describeFetchError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (error.name === "TimeoutError") return "timed out";
  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
  return `${error.message}${cause}`;
}

// ---------------------------------------------------------------------------
// The table

export type StatusRow = {
  bar: "recall" | "cost";
  from: string;
  figure: string;
  needed: string;
  outcome: BarOutcome;
};

export type LaunchBarStatus = {
  rows: StatusRow[];
  /** Which cost row the cost bar is judged on: `eval`, `production`, or `unknown`. */
  costOfRecord: "eval" | "production" | "unknown";
  /** One line per bar, the cost bar judged on its bar of record: `recall: pass`, `cost: pass (production)`. */
  summary: string[];
  /** Lines under the table: which cost row is the bar of record, and a model mismatch. */
  notes: string[];
};

/**
 * The model a reviewer label or report names, bare: `openai gpt-5.6-luna
 * (reasoning low)`, `openai/gpt-5.6-luna` and `codex:gpt-5.6-luna#high` all
 * give `gpt-5.6-luna`, so the eval and production can be compared.
 */
export function bareModel(label: string): string {
  const withoutNotes = label.replace(/\([^)]*\)/g, " ").trim();
  const last = withoutNotes.split(/\s+/).at(-1) ?? "";
  const afterPrefix = last.split(/[/:]/).at(-1) ?? "";
  return afterPrefix.replace(/[#+].*$/, "").toLowerCase();
}

/** The bare models in a production report row: a review that used two names both. */
function bareModels(model: string | null): string[] {
  if (model === null) return [];
  return model
    .split(",")
    .map((part) => bareModel(part))
    .filter(Boolean);
}

function usd(value: number): string {
  return `$${value > 0 && value < 0.01 ? value.toFixed(4) : value.toFixed(2)}`;
}

function costOutcome(median: number | undefined, thresholds: LaunchBarThresholds): BarOutcome {
  if (median === undefined || !Number.isFinite(median)) return "unknown";
  return median < thresholds.maxMedianDollarsPerReview ? "pass" : "fail";
}

function productionModelsText(cost: ProductionCost): string {
  if (cost.models.length === 0) return "model not recorded";
  return cost.models
    .map((row) =>
      cost.models.length === 1
        ? (row.model ?? "model not recorded")
        : `${row.model ?? "not recorded"} (${row.reviews})`,
    )
    .join(", ");
}

export function launchBarStatus(input: {
  runs: readonly RecordedRun[];
  production: ProductionRead;
  thresholds: LaunchBarThresholds;
}): LaunchBarStatus {
  const { thresholds, production } = input;
  const run = input.runs.at(-1);
  const recallNeeded = `at least ${thresholds.minBarRecallPlaced.toFixed(2)} placed`;
  const costNeeded = `median under ${usd(thresholds.maxMedianDollarsPerReview)}`;
  const rows: StatusRow[] = [];
  const notes: string[] = [];

  // Recall, from the eval.
  if (run === undefined) {
    rows.push({
      bar: "recall",
      from: "eval",
      figure: "not recorded",
      needed: recallNeeded,
      outcome: "unknown",
    });
  } else {
    let outcome: BarOutcome = "unknown";
    if (run.recall !== undefined && run.recallComplete) {
      outcome = run.recall >= thresholds.minBarRecallPlaced ? "pass" : "fail";
    }
    rows.push({
      bar: "recall",
      from: `eval ${run.date} ${run.commit}, ${run.reviewer}`,
      figure: run.recallText,
      needed: recallNeeded,
      outcome,
    });
  }

  // Cost, from the eval.
  rows.push({
    bar: "cost",
    from: run === undefined ? "eval" : `eval ${run.date} ${run.commit}, ${run.reviewer}`,
    figure:
      run === undefined
        ? "not recorded"
        : run.medianDollars === undefined
          ? "no price"
          : `median ${usd(run.medianDollars)}`,
    needed: costNeeded,
    outcome: run === undefined ? "unknown" : costOutcome(run.medianDollars, thresholds),
  });

  // Cost, from production.
  let costOfRecord: LaunchBarStatus["costOfRecord"] = "unknown";
  if (production.status === "unknown") {
    rows.push({
      bar: "cost",
      from: "production",
      figure: `unknown (${production.why})`,
      needed: costNeeded,
      outcome: "unknown",
    });
    if (run?.medianDollars !== undefined) {
      notes.push(
        "The cost bar of record is unknown until production is read; the eval row stands in.",
      );
    }
  } else {
    const { cost } = production;
    const { overall } = cost;
    const evalModel = run ? bareModel(run.reviewer) : "";
    const matching = cost.models.filter((row) => bareModels(row.model).includes(evalModel));
    // With several models in production, the eval model's own median is the
    // figure of record, not the week's overall median.
    const ownModel =
      run !== undefined && overall !== null && cost.models.length > 1 ? matching[0] : undefined;
    const judgedMedian = ownModel ? ownModel.medianUsd : overall?.medianUsd;
    rows.push({
      bar: "cost",
      from: `production ${cost.week.start} to ${cost.week.last}, ${productionModelsText(cost)}`,
      figure:
        overall === null
          ? "no review called a model that week"
          : `median ${usd(overall.medianUsd)}${overall.p90Usd !== undefined ? `, 90th percentile ${usd(overall.p90Usd)}` : ""}, ${overall.reviews} reviews`,
      needed: costNeeded,
      outcome:
        overall === null || judgedMedian === undefined
          ? "unknown"
          : costOutcome(judgedMedian, thresholds),
    });

    if (run === undefined || overall === null) {
      costOfRecord = overall === null ? (run ? "eval" : "unknown") : "production";
    } else if (matching.length > 0) {
      costOfRecord = "production";
      if (cost.models.length > 1) {
        const [first] = matching;
        if (first) {
          notes.push(
            `Production for ${first.model ?? evalModel} alone: median ${usd(first.medianUsd)} over ${first.reviews} reviews. The production row is judged on this figure.`,
          );
        }
      }
    } else {
      costOfRecord = "eval";
      notes.push(
        `Model mismatch: the eval ran ${run.reviewer}; production ran ${productionModelsText(cost)}. The two cost rows are not the same model.`,
      );
    }
    if (costOfRecord === "eval") {
      notes.unshift(
        `The cost bar of record is the eval's, since production has no figure for ${evalModel}.`,
      );
    }
  }

  const recallRow = rows[0] as StatusRow;
  const recordRow =
    costOfRecord === "eval" ? rows[1] : costOfRecord === "production" ? rows[2] : undefined;
  const summary = [
    `recall: ${run === undefined ? "not recorded" : recallRow.outcome}`,
    `cost: ${recordRow ? `${recordRow.outcome} (${costOfRecord})` : "unknown"}`,
  ];
  return { rows, costOfRecord, summary, notes };
}

function pad(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - text.length));
}

/** The status as a markdown table with aligned columns, the bars it is judged on, and its notes. */
export function renderLaunchBarStatus(
  status: LaunchBarStatus,
  thresholds: LaunchBarThresholds,
): string {
  const header = ["Bar", "From", "Figure", "Needed", "Result"];
  const body = status.rows.map((row) => [row.bar, row.from, row.figure, row.needed, row.outcome]);
  const widths = header.map((title, i) =>
    Math.max(title.length, 3, ...body.map((cells) => (cells[i] ?? "").length)),
  );
  const line = (cells: readonly string[]) =>
    `| ${cells.map((cell, i) => pad(cell.replace(/\|/g, "/"), widths[i] ?? 0)).join(" | ")} |`;
  return [
    `Launch bars, from tests/review-eval/launch-bar.json: recall at least ${thresholds.minBarRecallPlaced.toFixed(2)} placed, median under ${usd(thresholds.maxMedianDollarsPerReview)} per review.`,
    "",
    line(header),
    line(widths.map((width) => "-".repeat(width))),
    ...body.map(line),
    "",
    ...status.summary,
    ...status.notes,
  ].join("\n");
}

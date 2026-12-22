/**
 * The launch-bar history (SI-232): one row per recorded run in
 * docs/developer/launch-bar-runs.md, so how the reviewer trends against the
 * cost bar, and its recall for information, across models, prompts and
 * budgets is in one place.
 *
 * Every run prints its row under the launch-bar lines, ready to paste.
 * `--record` also appends it to the file, creating the file with its header
 * the first time. Earlier rows are never rewritten.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { BAR_PRS, LAUNCH_BAR, type LaunchBarThresholds, type LaunchBarVerdict } from "./launch-bar";

/** Where the history lives, from the repository root. */
export const LAUNCH_BAR_RUNS_PATH = "docs/developer/launch-bar-runs.md";

export const LAUNCH_BAR_COLUMNS = [
  "Date",
  "Commit",
  "Reviewer",
  "Budget",
  "Repeats",
  "Bar recall placed",
  "Median $/review",
  "Mean $/review",
  "Recall (info)",
  "Cost bar",
] as const;

/**
 * The name the "Recall (info)" column had while recall was a launch bar
 * (before Dec 22, 2026). A history whose table still has it is read the same.
 */
export const LEGACY_RECALL_COLUMN = "Recall bar";

/** What a new row puts in the "Recall (info)" column: recall passes or fails nothing. */
export const RECALL_INFO_CELL = "info";

/** The file's opening: what the bar is, where it lives, and the table's header. */
export function launchBarRunsHeader(thresholds: LaunchBarThresholds = LAUNCH_BAR): string {
  const cases = [...BAR_PRS].sort((a, b) => a - b);
  return [
    "# Launch-bar runs",
    "",
    "One row per review eval run recorded with `npm run eval:review -- --launch-bar --record`",
    "(see [Review evals](review-evals.md)). Newest at the bottom; earlier rows are never rewritten.",
    "",
    "The launch bar, from `tests/review-eval/launch-bar.json`, is cost only: a median under",
    `$${thresholds.maxMedianDollarsPerReview.toFixed(2)} per review. The bar reads \`unknown\` when the model has no price.`,
    "",
    "Recall is not a launch bar (product decision, Dec 22, 2026). It is still measured and recorded,",
    "for information: the share of the bar set's expected findings placed at the right spot, the mean",
    `of the rounds. The bar set is the #${cases[0]} to #${cases.at(-1)} cases. The "Recall (info)" column held the`,
    `recall bar's verdict while recall was a bar; rows recorded since read \`${RECALL_INFO_CELL}\`, and earlier rows`,
    "keep the verdict as recorded.",
    "",
    "Before asking for a run, run `npm run eval:review -- --launch-bar --estimate` with the run's flags",
    "less `--record`, and quote the low and high figures it prints. It calls no model.",
    "",
    "Before starting an approved run, run `npm run eval:review -- --check` with the run's flags and",
    "credentials. Using free read endpoints only, it checks that the token is active and can read",
    "Workers AI and the AI Gateway, where the run uses them, and that the model has a price. It reads",
    "and calls no model, so it does not prove the token may run inference.",
    "",
    "## Cost in production",
    "",
    "The weekly AI review cost report gives the cost of real reviews in production: the median, the",
    "90th percentile and the number of reviews that called a model, overall and per model. The",
    "housekeeping job posts it each Monday as a comment on the `Weekly AI review cost` issue in",
    "`@stratum/stratum`. `npm run launch-bar:status` reads the newest one through the Stratum API and",
    "prints it in one table beside the newest run recorded below.",
    "",
    "The production figure is the cost bar of record. The eval's median is the bar of record only when",
    "production has no figure for the eval's model.",
    "",
    "## Precision in production",
    "",
    "The same table's last row is production precision: of the AI review findings people marked Useful",
    "or Wrong on the change page, the share marked Useful, `useful / (useful + wrong)`. It adds up the",
    "marks in the newest four weekly reports, the last 28 days, and names the models marked and how many",
    'marks each had. Below 20 marks it reads "not enough marks" with the count, not a percentage. A week',
    "whose report could not count its marks, or counted only part of them, is named in the row.",
    "",
    "Precision is shown for information only. No bar is set for it yet, so it passes or fails nothing and",
    "is not in the summary lines under the table.",
    "",
    "## Runs",
    "",
    `| ${LAUNCH_BAR_COLUMNS.join(" | ")} |`,
    `|${LAUNCH_BAR_COLUMNS.map(() => "---").join("|")}|`,
    "",
  ].join("\n");
}

export type LaunchBarRun = {
  /** When the run finished. */
  ranAt: Date;
  /** The commit the eval ran from, short, or undefined when git can't say. */
  commit: string | undefined;
  /** The model and its effort, or the agent. */
  reviewer: string;
  /** `job` or `inline`, with its time; or what an agent ran under. */
  budget: string;
  repeats: number;
  /** Bar-set recall placed in each round, 0 to 1; empty when the run had no bar cases. */
  recallByRound: readonly number[];
  medianDollars: number | undefined;
  meanDollars: number | undefined;
  verdict: LaunchBarVerdict;
};

/**
 * Bar-set recall placed in each round: found over expected on the bar cases,
 * per round. A round with nothing expected on the bar set is left out.
 */
export function barRecallByRound(
  barCases: ReadonlySet<string>,
  scores: readonly { name: string; round?: number; expected: number; found: number }[],
): number[] {
  const rounds = new Map<number, { found: number; expected: number }>();
  for (const score of scores) {
    if (!barCases.has(score.name)) continue;
    const round = score.round ?? 0;
    const total = rounds.get(round) ?? { found: 0, expected: 0 };
    total.found += score.found;
    total.expected += score.expected;
    rounds.set(round, total);
  }
  return [...rounds.entries()]
    .sort(([a], [b]) => a - b)
    .filter(([, total]) => total.expected > 0)
    .map(([, total]) => total.found / total.expected);
}

/** A table cell: one line, and no `|` to break the row. */
function cell(text: string): string {
  return text.replace(/\s+/g, " ").replace(/\|/g, "/").trim();
}

function recallCell(run: LaunchBarRun): string {
  const { recall } = run.verdict;
  if (recall.value === undefined) return "no bar cases";
  const mean = recall.value.toFixed(2);
  const placed = `${recall.found.toFixed(1)} of ${recall.expected}`;
  const left = recall.missing > 0 ? `, ${recall.missing} bar cases left out` : "";
  if (run.recallByRound.length > 1) {
    const lo = Math.min(...run.recallByRound).toFixed(2);
    const hi = Math.max(...run.recallByRound).toFixed(2);
    return `${mean} (${placed}; rounds ${lo} to ${hi}${left})`;
  }
  return `${mean} (${placed}${left})`;
}

function dollarsCell(value: number | undefined): string {
  return value === undefined || !Number.isFinite(value) ? "no price" : `$${value.toFixed(4)}`;
}

/** The run's row, as it goes in the table. */
export function launchBarRow(run: LaunchBarRun): string {
  const cells = [
    run.ranAt.toISOString().slice(0, 10),
    run.commit ?? "unknown",
    run.reviewer,
    run.budget,
    String(run.repeats),
    recallCell(run),
    dollarsCell(run.medianDollars),
    dollarsCell(run.meanDollars),
    RECALL_INFO_CELL,
    run.verdict.cost.outcome,
  ].map(cell);
  return `| ${cells.join(" | ")} |`;
}

/**
 * Appends the row to the history at `path`, creating the file with its header
 * when it doesn't exist. What's already in the file is kept byte for byte.
 */
export function recordLaunchBarRow(
  path: string,
  row: string,
  thresholds: LaunchBarThresholds = LAUNCH_BAR,
): void {
  // Read, then append: no separate existence check that the file could change
  // after. A history that appears between the read and the create is not
  // overwritten: `wx` refuses to create over it, and the row is appended to
  // the file the other run created instead.
  const before = readIfExists(path);
  if (before === undefined) {
    const header = launchBarRunsHeader(thresholds);
    try {
      writeFileSync(path, `${header}${separatorAfter(header)}${row}\n`, { flag: "wx" });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  appendFileSync(path, `${separatorAfter(before ?? readFileSync(path, "utf8"))}${row}\n`);
}

/** The file's text, or undefined when there is no such file. */
function readIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** A newline to put after `text` before a new line, unless it already ends one. */
function separatorAfter(text: string): string {
  return text === "" || text.endsWith("\n") ? "" : "\n";
}

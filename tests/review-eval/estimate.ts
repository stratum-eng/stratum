/**
 * `npm run eval:review -- --estimate` (SI-319): what a run would cost, worked
 * out before any model is called, so a request for a run can quote a number.
 *
 * The run's own evaluator builds every prompt, as it would for the run, and a
 * provider that only records them answers each with an empty verdict. So the
 * characters counted are the ones the run would send (system prompt, policy,
 * the change's title and description, each part's diff with its line
 * numbers), and nothing leaves the machine.
 *
 * Tokens are characters divided by 4, the rule the gate itself reserves by.
 * The low figure is that input plus a modest output: the median output per
 * review of an earlier results file for the same model, or none. The high
 * figure is that input plus the output-token cap on every call, with the
 * repository context's per-call ceiling and exploration's rounds when the run
 * turns them on. A reasoning model's thinking is billed as output, so it is
 * in the high figure, and in the low one only as far as the earlier results
 * file's output counted it (a run with a reasoning effort stores the
 * provider's completion tokens, which can include thinking).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LLMEvaluator } from "../../src/evaluation/llm-evaluator";
import type {
  LlmProvider,
  LlmResponse,
  Message,
  RunOptions,
} from "../../src/evaluation/llm-provider";
import {
  buildJudgeMessages,
  type ExpectedFinding,
  judgeKnown,
  type Price,
  type ReviewCase,
  reviewCase,
} from "../../src/evaluation/review-eval";
import type { EvalPolicy } from "../../src/evaluation/types";
import type { AppError } from "../../src/utils/errors";
import type { Logger } from "../../src/utils/logger";
import { ok, type Result } from "../../src/utils/result";
import { BAR_PRS, LAUNCH_BAR } from "./launch-bar";

/** Characters per token: the gate's own reservation rule, and the estimate's. */
export const CHARS_PER_TOKEN = 4;

/** The judge's output cap, as `llmJudge` asks for it. */
export const JUDGE_MAX_OUTPUT_TOKENS = 8_000;

/** What one case's review sends, measured once; every round sends the same. */
export type CaseInput = {
  name: string;
  /** Calls the review makes: one per part of the diff. */
  calls: number;
  /** Characters of every call's messages, summed. */
  chars: number;
  /** In the launch bar's set (#495 to #502). */
  bar: boolean;
  /**
   * Characters of the judge's prompt before any reported finding is added;
   * 0 when no judge model would be asked (no expected findings and no known
   * false alarms, or `--judge location`).
   */
  judgeChars: number;
};

/** What a run would do and cost, before it does. */
export type EstimateInput = {
  cases: readonly CaseInput[];
  repeat: number;
  /** The reviewer's price per million tokens; undefined when none is known. */
  price: Price | undefined;
  /** The output-token cap of one call. */
  maxOutputTokens: number;
  /** The repository context's per-call ceiling, in characters; 0 when off. */
  contextChars: number;
  /** Exploration's limits when the run turns it on. */
  explore?: { rounds: number; chars: number };
  /** Median output tokens per review measured before, for the low figure. */
  priorOutputTokens?: number;
  /** The judge's price; undefined when no judge model is asked or none is known. */
  judgePrice?: Price | undefined;
};

/** Dollars, low and high. */
export type Range = { low: number; high: number };

export type CaseEstimate = {
  name: string;
  bar: boolean;
  inputTokens: Range;
  outputTokens: Range;
  /** Undefined when the model has no price. */
  dollars?: Range;
};

export type RunEstimate = {
  cases: number;
  repeat: number;
  reviews: number;
  /** Calls one round makes. */
  calls: number;
  chars: { mean: number; median: number; min: number; max: number };
  /** Mean input tokens per review, low and high. */
  inputTokensPerReview: Range;
  /** Output tokens per review the low figure assumes. */
  lowOutputTokens: number;
  perCase: CaseEstimate[];
  /** Mean dollars per review; undefined without a price. */
  perReview?: Range;
  /** Median dollars per review, as the launch bar reads cost. */
  medianPerReview?: Range;
  /** The whole run's reviews, every round. */
  total?: Range;
  /** Judge calls in the whole run, at most. */
  judgeCalls: number;
  /** The judge's dollars for the whole run; undefined without a judge price. */
  judgeTotal?: Range;
};

const tokens = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN);

function priced(inputTokens: number, outputTokens: number, price: Price): number {
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}

/** Median of numbers: the middle one, or the mean of the two middle ones. */
export function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid] ?? 0;
  return sorted.length % 2 ? hi : ((sorted[mid - 1] ?? 0) + hi) / 2;
}

/** One case's review, low and high. */
export function estimateCase(input: CaseInput, run: EstimateInput): CaseEstimate {
  // Low: what the prompts measured, and the output measured before (or none).
  const lowIn = tokens(input.chars);
  // High: each call carries its full context ceiling and answers up to its
  // cap; an exploring call may be made once per round and once for the
  // verdict, each resending the prompt, plus what the rounds read, exactly as
  // the gate reserves for it.
  const callsPerPart = run.explore ? run.explore.rounds + 1 : 1;
  const highIn =
    tokens(input.chars + input.calls * run.contextChars) * callsPerPart +
    (run.explore ? input.calls * tokens(run.explore.chars) * run.explore.rounds : 0);
  const highOut = input.calls * callsPerPart * run.maxOutputTokens;
  // An earlier run's output can't exceed what this run's caps allow.
  const lowOut = Math.min(run.priorOutputTokens ?? 0, highOut);
  const { price } = run;
  return {
    name: input.name,
    bar: input.bar,
    inputTokens: { low: lowIn, high: highIn },
    outputTokens: { low: lowOut, high: highOut },
    ...(price
      ? { dollars: { low: priced(lowIn, lowOut, price), high: priced(highIn, highOut, price) } }
      : {}),
  };
}

/** The run's estimate: pure, so a test can check it by hand. */
export function estimateRun(run: EstimateInput): RunEstimate {
  const repeat = Math.max(1, Math.floor(run.repeat) || 1);
  const perCase = run.cases.map((c) => estimateCase(c, run));
  const n = Math.max(1, perCase.length);
  const charsList = run.cases.map((c) => c.chars);
  const sum = (pick: (c: CaseEstimate) => number) => perCase.reduce((t, c) => t + pick(c), 0);
  const allPriced = perCase.length > 0 && perCase.every((c) => c.dollars !== undefined);
  const lows = perCase.map((c) => c.dollars?.low ?? 0);
  const highs = perCase.map((c) => c.dollars?.high ?? 0);
  // The judge is asked once per review that reports a finding on a case with
  // expected findings or known false alarms. Low: no finding reported, so no call. High: every call
  // of the review filled its output with findings, and the judge its own cap.
  const judged = run.cases.filter((c) => c.judgeChars > 0);
  const judgeHigh = run.judgePrice
    ? judged.reduce(
        (t, c) =>
          t +
          priced(
            tokens(c.judgeChars) + c.calls * run.maxOutputTokens,
            JUDGE_MAX_OUTPUT_TOKENS,
            run.judgePrice as Price,
          ),
        0,
      ) * repeat
    : undefined;
  return {
    cases: run.cases.length,
    repeat,
    reviews: run.cases.length * repeat,
    calls: run.cases.reduce((t, c) => t + c.calls, 0),
    chars: {
      mean: charsList.reduce((t, c) => t + c, 0) / n,
      median: medianOf(charsList),
      min: charsList.length ? Math.min(...charsList) : 0,
      max: charsList.length ? Math.max(...charsList) : 0,
    },
    inputTokensPerReview: {
      low: sum((c) => c.inputTokens.low) / n,
      high: sum((c) => c.inputTokens.high) / n,
    },
    lowOutputTokens: run.priorOutputTokens ?? 0,
    perCase,
    ...(allPriced
      ? {
          perReview: {
            low: lows.reduce((t, d) => t + d, 0) / n,
            high: highs.reduce((t, d) => t + d, 0) / n,
          },
          medianPerReview: { low: medianOf(lows), high: medianOf(highs) },
          total: {
            low: lows.reduce((t, d) => t + d, 0) * repeat,
            high: highs.reduce((t, d) => t + d, 0) * repeat,
          },
        }
      : {}),
    judgeCalls: judged.length * repeat,
    ...(judgeHigh !== undefined ? { judgeTotal: { low: 0, high: judgeHigh } } : {}),
  };
}

const usd = (value: number, places: number) => `$${value.toFixed(places)}`;
const count = (value: number) => Math.round(value).toLocaleString("en-US");

/** A dollar range, or "no price" when the model has none. */
export function rangeText(range: Range | undefined, places = 5): string {
  return range === undefined
    ? "no price"
    : `low ${usd(range.low, places)}, high ${usd(range.high, places)}`;
}

/** What was measured on an earlier run of the same model. */
export type PriorRun = {
  /** Where it was read: a results file, or the launch-bar history. */
  source: string;
  meanDollars?: number;
  medianDollars?: number;
  /** Median output tokens per review, when the source has them. */
  medianOutputTokens?: number;
  /**
   * The reasoning effort the source's run was made with, when it had one: its
   * output tokens are the provider's completion tokens, which can include the
   * model's thinking.
   */
  reasoningEffort?: string;
};

/** The estimate's lines, under the run's own header lines. */
export function estimateLines(
  estimate: RunEstimate,
  run: Pick<EstimateInput, "price" | "maxOutputTokens" | "contextChars" | "explore">,
  options: {
    header?: readonly string[];
    prior?: readonly PriorRun[];
    judge?: string;
    /**
     * The reasoning effort of the earlier run whose output the low figure
     * uses, when it had one: the method line then says that output can hold
     * that run's reasoning.
     */
    priorReasoningEffort?: string;
  } = {},
): string[] {
  const lines = [
    "ESTIMATE ONLY: no model was called and nothing was sent.",
    ...(options.header ?? []),
    `price            ${run.price ? `$${run.price.input} in, $${run.price.output} out per million tokens` : "no price for this model"}`,
    `reviews          ${estimate.cases} case${estimate.cases === 1 ? "" : "s"} x ${estimate.repeat} round${estimate.repeat === 1 ? "" : "s"} = ${estimate.reviews} review${estimate.reviews === 1 ? "" : "s"}, ${estimate.calls} call${estimate.calls === 1 ? "" : "s"} a round`,
    `input chars      ${count(estimate.chars.mean)} per review (median ${count(estimate.chars.median)}, ${count(estimate.chars.min)} to ${count(estimate.chars.max)})`,
    `input tokens     ${count(estimate.inputTokensPerReview.low)} per review (chars / ${CHARS_PER_TOKEN})${estimate.inputTokensPerReview.high > estimate.inputTokensPerReview.low ? `, up to ${count(estimate.inputTokensPerReview.high)} with ${[run.contextChars > 0 ? "context" : "", run.explore ? "exploration" : ""].filter((t) => t).join(" and ")}` : ""}`,
    `output tokens    low ${count(estimate.lowOutputTokens)} per review, high ${count(run.maxOutputTokens)} per call (the cap)`,
    `per review       ${rangeText(estimate.perReview)} (median ${rangeText(estimate.medianPerReview)})`,
    `whole run        ${rangeText(estimate.total, 4)}`,
  ];
  if (options.judge !== undefined) {
    lines.push(
      `judge            ${options.judge}: up to ${estimate.judgeCalls} call${estimate.judgeCalls === 1 ? "" : "s"}, ${rangeText(estimate.judgeTotal, 4)} for the run, not in the figures above`,
    );
  }
  for (const prior of options.prior ?? []) {
    const mean = prior.meanDollars === undefined ? "no price" : usd(prior.meanDollars, 5);
    const median = prior.medianDollars === undefined ? "no price" : usd(prior.medianDollars, 5);
    lines.push(`measured before  ${mean} per review (median ${median}), ${prior.source}`);
  }
  const lowOutput =
    estimate.lowOutputTokens > 0
      ? `${count(estimate.lowOutputTokens)} output tokens per review, the median of the earlier results file`
      : "no output (no earlier results file for this model)";
  // An earlier run with a reasoning effort stored the provider's completion
  // tokens as its output, which can include thinking, so its median carries
  // that run's reasoning into the low figure.
  const reasoning =
    estimate.lowOutputTokens > 0 && options.priorReasoningEffort !== undefined
      ? `Reasoning tokens are billed as output; the low figure includes the earlier run's (reasoning ${options.priorReasoningEffort}) as its provider counted them.`
      : "Reasoning tokens are billed as output and are not in the low figure.";
  lines.push(
    `method           tokens = characters / ${CHARS_PER_TOKEN}. Low: input plus ${lowOutput}. High: input${run.contextChars > 0 ? ` with ${count(run.contextChars)} chars of context a call` : ""}${run.explore ? ` resent on each of ${run.explore.rounds + 1} explore calls` : ""} plus the output cap on every call.`,
    `                 ${reasoning}`,
  );
  return lines;
}

/**
 * The launch bar's cost for an agentic reviewer: its input can't be counted
 * from the diffs, so only a recorded run can say.
 */
export function agentBarEstimateLines(): string[] {
  return ["cost bar         UNKNOWN: an agent's cost per review is only known from a recorded run"];
}

/**
 * The launch bar's cost by the estimate: the median per review over every
 * case in the run, as a recorded run measures it, once the run holds the
 * whole bar set.
 */
export function barEstimateLines(
  estimate: RunEstimate,
  missing: number,
  allowed = LAUNCH_BAR.maxMedianDollarsPerReview,
): string[] {
  const bar = estimate.perCase.filter((c) => c.bar);
  const head = `bar set          ${bar.length} case${bar.length === 1 ? "" : "s"} (#495-#502)${missing > 0 ? `, ${missing} left out by --case` : ""}`;
  if (bar.length === 0) return [head, "cost bar         no bar cases in this run: UNKNOWN"];
  const all = estimate.perCase;
  if (all.some((c) => c.dollars === undefined)) {
    return [head, `cost bar         no price for this model, ${usd(allowed, 3)} allowed: UNKNOWN`];
  }
  const low = medianOf(all.map((c) => c.dollars?.low ?? 0));
  const high = medianOf(all.map((c) => c.dollars?.high ?? 0));
  let verdict: string;
  if (missing > 0) verdict = "UNKNOWN, the whole bar set is needed";
  else if (high < allowed) verdict = "PASS at both ends";
  else if (low >= allowed) verdict = "FAIL at both ends";
  else verdict = "depends on the output";
  return [
    head,
    `cost bar         run median low ${usd(low, 4)}, high ${usd(high, 4)} per review, under ${usd(allowed, 3)} needed: ${verdict}`,
  ];
}

const quiet = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => quiet,
} as unknown as Logger;

/** An empty verdict, so the evaluator goes no further than one call a part. */
const EMPTY_VERDICT = JSON.stringify({ score: 1, summary: "estimate", findings: [] });

/**
 * A provider that never calls a model: it records each call's messages and
 * answers with an empty verdict and no usage.
 */
export class RecordingProvider implements LlmProvider {
  readonly calls: { model: string; chars: number; options?: RunOptions }[] = [];

  async run(
    model: string,
    messages: Message[],
    options?: RunOptions,
  ): Promise<Result<LlmResponse, AppError>> {
    const chars = messages.reduce((t, m) => t + m.content.length, 0);
    this.calls.push({ model, chars, ...(options ? { options } : {}) });
    return ok({ text: EMPTY_VERDICT });
  }
}

/**
 * The judge prompt's characters with no reported finding yet, for the judge's
 * list ({@link judgeKnown}: expected findings, then known false alarms). 0 for
 * an empty list, which the judge is never asked about.
 */
export function judgeBaseChars(known: readonly ExpectedFinding[]): number {
  if (known.length === 0) return 0;
  return buildJudgeMessages([...known], []).reduce((t, m) => t + m.content.length, 0);
}

/**
 * What each case's review would send, measured through the run's own
 * evaluator with {@link RecordingProvider}. No file source is given, so no
 * repository context is read and nothing explores: the estimate adds those
 * from their limits instead.
 */
export async function measureReviewInput(
  cases: readonly ReviewCase[],
  policy: EvalPolicy,
  options: { judge: boolean },
): Promise<CaseInput[]> {
  const measured: CaseInput[] = [];
  for (const testCase of cases) {
    const provider = new RecordingProvider();
    const result = await reviewCase(new LLMEvaluator(provider), testCase, policy, quiet);
    if (!result.success) throw new Error(`${testCase.name}: ${result.error.message}`);
    measured.push({
      name: testCase.name,
      calls: provider.calls.length,
      chars: provider.calls.reduce((t, c) => t + c.chars, 0),
      bar: BAR_PRS.has(testCase.source?.pr ?? 0),
      judgeChars: options.judge ? judgeBaseChars(judgeKnown(testCase)) : 0,
    });
  }
  return measured;
}

/** What the estimate reads from a results file, once checked. */
type StoredResults = {
  ranAt?: string;
  model: string;
  reasoningEffort?: string;
  /** The policy file the run reviewed under (`+policy`), if any. */
  policy?: string;
  summary: { dollarsPerReview?: number; dollarsPerReviewMedian?: number };
  /** Each case's output tokens, where the case gives a finite number. */
  outputTokens: number[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A parsed results file as {@link StoredResults}, or undefined when it can't
 * be used: not an object, no model id, or a field the estimate reads (ranAt,
 * reasoningEffort, summary, cases) of the wrong type. An older file that
 * leaves out the optional fields is still read; a case entry that is not an
 * object, or has no numeric outputTokens, adds no output figure.
 */
export function storedResults(value: unknown): StoredResults | undefined {
  if (!isRecord(value) || typeof value.model !== "string") return undefined;
  const { ranAt, reasoningEffort, policy, summary, cases } = value;
  if (ranAt !== undefined && typeof ranAt !== "string") return undefined;
  if (policy !== undefined && policy !== null && typeof policy !== "string") return undefined;
  if (reasoningEffort !== undefined && reasoningEffort !== null) {
    if (typeof reasoningEffort !== "string") return undefined;
  }
  if (summary !== undefined && !isRecord(summary)) return undefined;
  if (cases !== undefined && !Array.isArray(cases)) return undefined;
  const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
  const mean = summary?.dollarsPerReview;
  const median = summary?.dollarsPerReviewMedian;
  return {
    ...(ranAt !== undefined ? { ranAt } : {}),
    model: value.model,
    ...(typeof reasoningEffort === "string" ? { reasoningEffort } : {}),
    ...(typeof policy === "string" ? { policy } : {}),
    summary: {
      ...(finite(mean) ? { dollarsPerReview: mean } : {}),
      ...(finite(median) ? { dollarsPerReviewMedian: median } : {}),
    },
    outputTokens: (cases ?? [])
      .map((c: unknown) => (isRecord(c) ? c.outputTokens : undefined))
      .filter(finite),
  };
}

/**
 * The newest results file in `files` for this model, effort and policy file
 * (none for a run without `+policy`), read as a {@link PriorRun}. Files that
 * can't be read or parsed are skipped.
 */
export function priorFromResults(
  files: readonly string[],
  model: string,
  reasoningEffort: string | undefined,
  policy?: string,
): PriorRun | undefined {
  let best: { ranAt: string; path: string; stored: StoredResults } | undefined;
  for (const path of files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      continue;
    }
    const stored = storedResults(parsed);
    if (stored === undefined) continue;
    if (stored.model !== model || stored.reasoningEffort !== reasoningEffort) continue;
    if (stored.policy !== policy) continue;
    const ranAt = stored.ranAt ?? "";
    if (!best || ranAt > best.ranAt) best = { ranAt, path, stored };
  }
  if (!best) return undefined;
  const outputs = best.stored.outputTokens;
  const { dollarsPerReview, dollarsPerReviewMedian } = best.stored.summary;
  return {
    source: `${best.path}${best.ranAt ? ` (${best.ranAt.slice(0, 10)})` : ""}`,
    ...(dollarsPerReview !== undefined ? { meanDollars: dollarsPerReview } : {}),
    ...(dollarsPerReviewMedian !== undefined ? { medianDollars: dollarsPerReviewMedian } : {}),
    ...(outputs.length > 0 ? { medianOutputTokens: medianOf(outputs) } : {}),
    ...(best.stored.reasoningEffort !== undefined
      ? { reasoningEffort: best.stored.reasoningEffort }
      : {}),
  };
}

/** A `$0.0123` cell of the history, or undefined for "no price". */
function dollarCell(text: string | undefined): number | undefined {
  const match = /^\$(\d+(?:\.\d+)?)$/.exec(text?.trim() ?? "");
  return match ? Number(match[1]) : undefined;
}

/**
 * The last row of the launch-bar history (launch-bar-runs.md) whose reviewer
 * is exactly `reviewer`, as the run would write it.
 */
export function priorFromHistory(markdown: string, reviewer: string): PriorRun | undefined {
  let found: PriorRun | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    if (!line.startsWith("| ") || line.startsWith("| Date ")) continue;
    const cells = line.slice(1, line.endsWith("|") ? -1 : undefined).split("|");
    if (cells.length < 8 || cells[2]?.trim() !== reviewer) continue;
    const median = dollarCell(cells[6]);
    const mean = dollarCell(cells[7]);
    found = {
      source: `launch-bar history (${cells[0]?.trim()})`,
      ...(mean !== undefined ? { meanDollars: mean } : {}),
      ...(median !== undefined ? { medianDollars: median } : {}),
    };
  }
  return found;
}

/** The `.json` files in a results directory, or none when it doesn't exist. */
export function resultsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => join(dir, name));
}

/** Earlier measurements of this reviewer: the newest results file, then the history's last row. */
export function priorRuns(options: {
  model: string;
  reasoningEffort: string | undefined;
  /** The policy file the run reviews under (`+policy`), if any. */
  policyLabel?: string | undefined;
  reviewer: string;
  resultsFiles: readonly string[];
  historyPath: string;
}): PriorRun[] {
  const prior: PriorRun[] = [];
  const fromResults = priorFromResults(
    options.resultsFiles,
    options.model,
    options.reasoningEffort,
    options.policyLabel,
  );
  if (fromResults) prior.push(fromResults);
  let history: string | undefined;
  try {
    history = readFileSync(options.historyPath, "utf8");
  } catch {
    history = undefined;
  }
  const fromHistory =
    history === undefined ? undefined : priorFromHistory(history, options.reviewer);
  if (fromHistory) prior.push(fromHistory);
  return prior;
}

/** A `replay:`, `codex:` or `ocr:` model: an agentic reviewer, not a model call. */
export function isAgenticModel(model: string | undefined): boolean {
  return (
    model !== undefined &&
    (model.startsWith("replay:") || model.startsWith("codex:") || model.startsWith("ocr:"))
  );
}

/** Why an agentic run is refused without a judge choice. */
export const AGENTIC_JUDGE_NEEDED = "an agentic reviewer needs --judge-model or --judge location";

/**
 * An agentic reviewer (`replay:` included) has no model of its own to judge
 * with, so a run needs `--judge-model M` or `--judge location`. The reason it
 * is refused, or undefined when it may go on; `--estimate` checks the same, so
 * it never prices a run that would be refused.
 */
export function agenticJudgeProblem(args: {
  model?: string | undefined;
  judgeModel?: string | undefined;
}): string | undefined {
  return isAgenticModel(args.model) && !args.judgeModel ? AGENTIC_JUDGE_NEEDED : undefined;
}

/** Everything `--estimate` needs from the run, resolved as the run would. */
export type EstimateCommand = {
  cases: readonly ReviewCase[];
  /** Every case in the suite, to count bar cases a `--case` run left out. */
  allCases: readonly ReviewCase[];
  policy: EvalPolicy;
  repeat: number;
  price: Price | undefined;
  maxOutputTokens: number;
  contextChars: number;
  explore?: { rounds: number; chars: number };
  /** The judge model, or undefined for `--judge location`. */
  judgeModel: string | undefined;
  judgePrice: Price | undefined;
  model: string;
  reasoningEffort: string | undefined;
  /** The policy file the run reviews under (`+policy`), if any. */
  policyLabel?: string;
  /** The reviewer as the launch-bar history names it. */
  reviewer: string;
  resultsFiles: readonly string[];
  historyPath: string;
  launchBar: boolean;
  header: readonly string[];
};

/** `--estimate`: the lines to print. Makes no network call. */
export async function estimateCommand(command: EstimateCommand): Promise<string[]> {
  const inputs = await measureReviewInput(command.cases, command.policy, {
    judge: command.judgeModel !== undefined,
  });
  const prior = priorRuns(command);
  const priorOutput = prior.find((p) => p.medianOutputTokens !== undefined);
  const priorOutputTokens = priorOutput?.medianOutputTokens;
  const run: EstimateInput = {
    cases: inputs,
    repeat: command.repeat,
    price: command.price,
    maxOutputTokens: command.maxOutputTokens,
    contextChars: command.contextChars,
    ...(command.explore ? { explore: command.explore } : {}),
    ...(priorOutputTokens !== undefined ? { priorOutputTokens } : {}),
    judgePrice: command.judgePrice,
  };
  const estimate = estimateRun(run);
  const lines = estimateLines(estimate, run, {
    header: command.header,
    prior,
    ...(command.judgeModel !== undefined ? { judge: command.judgeModel } : {}),
    ...(priorOutput?.reasoningEffort !== undefined
      ? { priorReasoningEffort: priorOutput.reasoningEffort }
      : {}),
  });
  if (command.launchBar) {
    const picked = new Set(command.cases.map((c) => c.name));
    const missing = command.allCases.filter(
      (c) => BAR_PRS.has(c.source?.pr ?? 0) && !picked.has(c.name),
    ).length;
    lines.push(...barEstimateLines(estimate, missing));
  }
  return lines;
}

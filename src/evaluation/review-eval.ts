/**
 * Scoring for the review eval suite: how much of what a reviewer should have
 * found did the `llm` gate find, and how much else did it say.
 *
 * The daily canary (`src/services/evaluation-health.ts`) asks one question of
 * two synthetic diffs: does the model still tell sound from unsound? That
 * catches a dead model, not a weak one. The suite asks the reviewer's question
 * of real diffs from this repository, each with the findings other reviewers
 * raised on it, and scores recall, false positives, tokens, dollars and latency
 * (`docs/developer/review-evals.md`). The canary's cases are the same
 * {@link ReviewCase} shape, and both go through {@link reviewCase}, so the
 * smoke test and the suite cannot drift apart in how they call the gate.
 *
 * Everything here is pure apart from the provider and judge calls it is handed,
 * so the runner (`tests/review-eval/run.ts`) is a thin CLI over it.
 */
import { DEFAULT_MODEL_PRICES } from "../billing/review-budget";
import type { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import type { Result } from "../utils/result";
import type { LlmProvider, LlmResponse, Message, RunOptions } from "./llm-provider";
import type { ReviewFileSource } from "./review-context";
import type { EvalPolicy, EvalResult, Evaluator } from "./types";

export type Severity = "blocker" | "major" | "minor" | "nit";

/** A problem a reviewer should raise on a case, where it is in the new file. */
export interface ExpectedFinding {
  file: string;
  /** Inclusive line range on the new side of the diff. */
  lines: [number, number];
  category: string;
  severity: Severity;
  summary: string;
  /** Which reviewers raised it, for provenance only. */
  foundBy?: string[];
}

/**
 * One diff to review. The canary's two cases use only `name`, `diff` and
 * `shouldPass`; the suite's cases add the change's text and what should be
 * found.
 */
export interface ReviewCase {
  name: string;
  diff: string;
  title?: string;
  description?: string;
  shouldPass: boolean;
  expected?: ExpectedFinding[];
  /**
   * Findings a reviewer has reported on this case that a person triaged as
   * wrong. Only a report that matches one of these is a false positive; a
   * report that matches neither list is unlisted, waiting for triage.
   */
  falseAlarms?: KnownFalseAlarm[];
  /** Where the case came from: the suite's cases name the commit reviewed. */
  source?: { pr?: number; sha?: string; base?: string; reviewedBy?: string[] };
}

/** A reported finding triaged as wrong, kept so the next report of it scores as a false positive. */
export interface KnownFalseAlarm {
  file?: string;
  /** Inclusive line range on the new side, where the report pointed. */
  lines?: [number, number];
  /** What the report claimed, in a sentence. */
  summary: string;
  /** Why it is wrong, for whoever reads the case next. */
  why?: string;
}

/** A finding the reviewer reported, with the location it gave, if any. */
export interface ReportedFinding {
  file?: string;
  line?: number;
  endLine?: number;
  text: string;
}

/**
 * Run one case through an evaluator, exactly as the gate would see the diff.
 * The canary and the suite both call this.
 */
export function reviewCase(
  evaluator: Evaluator,
  testCase: ReviewCase,
  policy: EvalPolicy,
  logger: Logger,
  files?: ReviewFileSource,
): Promise<Result<EvalResult, AppError>> {
  // The title and description go to the reviewer as they would for a real
  // change (SI-30), so a case measures the gate as it runs; so do the files at
  // the case's commit, when the caller can read them (SI-34).
  const change = {
    ...(testCase.title !== undefined ? { title: testCase.title } : {}),
    ...(testCase.description !== undefined ? { description: testCase.description } : {}),
  };
  const context = {
    ...(Object.keys(change).length > 0 ? { change } : {}),
    ...(files ? { files } : {}),
  };
  return Object.keys(context).length > 0
    ? evaluator.evaluate(testCase.diff, policy, logger, context)
    : evaluator.evaluate(testCase.diff, policy, logger);
}

/** Paths a unified diff adds or modifies, from its `+++ b/` headers. */
export function diffFiles(diff: string): string[] {
  const files: string[] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/")) files.push(line.slice("+++ b/".length));
  }
  return files;
}

/**
 * Issues the evaluator adds about itself rather than about the change. They
 * are not findings, so they are neither recall nor false positives.
 */
const SELF_REPORT_PREFIXES = [
  "Diff truncated for review:",
  "Model response (",
  // What a review in parts (SI-34) says about its own coverage.
  "Not reviewed (",
  "Reviewed only in part (",
  "Reviewed in full:",
  "Left out of review (",
];

const LOCATION =
  /(?<file>[A-Za-z0-9_.@/-]+\.[A-Za-z0-9]+)(?:(?::|#L|,? lines? )(?<start>\d+)(?:\s*[-–]\s*L?(?<end>\d+))?)?/g;

/**
 * Read a location out of a finding written as prose. The gate's verdict today
 * carries `issues` as bare strings, so a location is only what the model chose
 * to write: a path the diff touches, optionally with `:line` or `:start-end`.
 * A path the diff does not touch is ignored, so a mention of a dependency or a
 * doc is not mistaken for where the problem is.
 */
export function locateInText(
  text: string,
  files: readonly string[],
): Omit<ReportedFinding, "text"> {
  for (const match of text.matchAll(LOCATION)) {
    const named = match.groups?.file ?? "";
    const file = files.find((f) => f === named || f.endsWith(`/${named}`));
    if (file === undefined) continue;
    const start = match.groups?.start ? Number(match.groups.start) : undefined;
    const end = match.groups?.end ? Number(match.groups.end) : undefined;
    return {
      file,
      ...(start !== undefined ? { line: start } : {}),
      ...(end !== undefined && start !== undefined && end >= start ? { endLine: end } : {}),
    };
  }
  return {};
}

/** The findings in a verdict, located where the reviewer said they are. */
export function reportedFindings(result: EvalResult, diff: string): ReportedFinding[] {
  const files = diffFiles(diff);
  return (result.issues ?? [])
    .filter((issue) => !SELF_REPORT_PREFIXES.some((prefix) => issue.startsWith(prefix)))
    .map((text) => ({ ...locateInText(text, files), text }));
}

/**
 * Lines either side of an expected range that still count as the same place.
 * Ten, not five: reviewers often point at the line that calls the broken code
 * or at the top of the function, a few lines from where the fix went.
 */
export const LINE_TOLERANCE = 10;

/**
 * Does a reported location agree with an expected one? `unknown` when the
 * reviewer gave no file: that is not a wrong location, it is none.
 * `other-file` when it names another file: reported locations come from
 * {@link locateInText}, which keeps only files the diff changes. Once the judge
 * says it is the same problem, that is the root cause or the symptom seen from
 * the other side, and the author still knows where to look.
 */
export function locationAgrees(
  reported: ReportedFinding,
  expected: ExpectedFinding,
): "yes" | "other-file" | "no" | "unknown" {
  if (reported.file === undefined) return "unknown";
  if (reported.file !== expected.file) return "other-file";
  if (reported.line === undefined) return "yes";
  const start = reported.line;
  const end = reported.endLine ?? reported.line;
  const [lo, hi] = expected.lines;
  return start <= hi + LINE_TOLERANCE && end >= lo - LINE_TOLERANCE ? "yes" : "no";
}

/**
 * Decides which reported findings describe the same problem as which expected
 * ones. Returns `[expectedIndex, reportedIndex]` pairs. An LLM in the runner; a
 * table in the tests.
 */
export type Judge = (
  expected: readonly ExpectedFinding[],
  reported: readonly ReportedFinding[],
) => Promise<Array<[number, number]>>;

/** Is a judged pair at a place the author can act on? Same lines, or another file the diff changes. */
export function placed(reported: ReportedFinding, expected: ExpectedFinding): boolean {
  const agrees = locationAgrees(reported, expected);
  return agrees === "yes" || agrees === "other-file";
}

/** The judge's instructions. The judge answers only about sameness, never about whether a finding is right. */
const JUDGE_SYSTEM = [
  "You compare code review findings.",
  "You get EXPECTED findings (claims already recorded about a change) and REPORTED findings (what a reviewer said).",
  "Pair an expected finding with a reported one only when both describe the same underlying problem,",
  "not merely the same file or topic. A reported finding that names the root cause of an expected one,",
  "or the same defect where it shows up in another file, describes the same problem.",
  "A vague reported finding ('consider edge cases') matches nothing.",
  "Each expected and each reported finding is used at most once.",
  'Respond with ONLY JSON: {"pairs": [[<expected index>, <reported index>], ...]}',
].join(" ");

export function buildJudgeMessages(
  expected: readonly ExpectedFinding[],
  reported: readonly ReportedFinding[],
): Message[] {
  const list = (items: string[]) => items.map((item, i) => `${i}. ${item}`).join("\n");
  return [
    { role: "system", content: JUDGE_SYSTEM },
    {
      role: "user",
      content: [
        "EXPECTED:",
        list(
          expected.map((e) =>
            e.file === "" ? e.summary : `[${e.file}:${e.lines[0]}-${e.lines[1]}] ${e.summary}`,
          ),
        ),
        "",
        "REPORTED:",
        list(reported.map((r) => r.text)),
      ].join("\n"),
    },
  ];
}

/**
 * What identifies an entry of the judge's list across edits to a case: its
 * kind, place and summary, so an expected finding and a false alarm that say
 * the same thing stay apart.
 */
export function entryKey(entry: ExpectedFinding, falseAlarm: boolean): string {
  return `${falseAlarm ? "false alarm" : "expected"} ${entry.file}:${entry.lines[0]}-${entry.lines[1]} ${entry.summary}`;
}

/** The judge's list for a case, as {@link entryKey}s: expected findings, then false alarms. */
export function knownKeys(testCase: ReviewCase): string[] {
  return [
    ...(testCase.expected ?? []).map((e) => entryKey(e, false)),
    ...(testCase.falseAlarms ?? []).map((a) => entryKey(falseAlarmAsExpected(a), true)),
  ];
}

/**
 * The judge's list for a case: its expected findings, then its known false
 * alarms as {@link falseAlarmAsExpected} gives them. {@link scoreCase} asks
 * the judge with this list, and the review eval's estimate sizes the judge's
 * prompt from it, so the two can't drift apart.
 */
export function judgeKnown(
  testCase: Pick<ReviewCase, "expected" | "falseAlarms">,
): ExpectedFinding[] {
  return [...(testCase.expected ?? []), ...(testCase.falseAlarms ?? []).map(falseAlarmAsExpected)];
}

/**
 * A known false alarm in the judge's EXPECTED list. The judge only says
 * whether two findings are the same problem, so it is not told which entries
 * are real; the scoring knows from the index.
 */
export function falseAlarmAsExpected(alarm: KnownFalseAlarm): ExpectedFinding {
  return {
    file: alarm.file ?? "",
    lines: alarm.lines ?? [0, 0],
    category: "false-alarm",
    severity: "nit",
    summary: alarm.summary,
  };
}

/**
 * Read the judge's pairs, keeping only in-range, one-to-one ones. A judge that
 * answers badly matches nothing, which scores the reviewer low rather than
 * high: the suite should under-claim, never over-claim.
 */
export function parseJudgePairs(
  text: string,
  expectedCount: number,
  reportedCount: number,
): Array<[number, number]> {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  let body: unknown;
  try {
    body = JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
  const pairs = (body as { pairs?: unknown } | null)?.pairs;
  if (!Array.isArray(pairs)) return [];
  const usedE = new Set<number>();
  const usedR = new Set<number>();
  const out: Array<[number, number]> = [];
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const [e, r] = pair as unknown[];
    if (!Number.isInteger(e) || !Number.isInteger(r)) continue;
    const ei = e as number;
    const ri = r as number;
    if (ei < 0 || ei >= expectedCount || ri < 0 || ri >= reportedCount) continue;
    if (usedE.has(ei) || usedR.has(ri)) continue;
    usedE.add(ei);
    usedR.add(ri);
    out.push([ei, ri]);
  }
  return out;
}

/** A judge backed by a model behind the same provider seam as the gate. */
export function llmJudge(provider: LlmProvider, model: string): Judge {
  return async (expected, reported) => {
    if (expected.length === 0 || reported.length === 0) return [];
    // Room for a judge that reasons before it answers; the answer is small.
    const answer = await provider.run(model, buildJudgeMessages(expected, reported), {
      maxOutputTokens: 8_000,
    });
    if (!answer.success) throw answer.error;
    return parseJudgePairs(answer.data.text, expected.length, reported.length);
  };
}

/**
 * A judge that uses location alone: same file, overlapping lines. For runs with
 * no judge model. It over-counts (a different bug on the same lines matches),
 * so results scored this way are labelled as such.
 */
export const locationJudge: Judge = async (expected, reported) => {
  const usedR = new Set<number>();
  const out: Array<[number, number]> = [];
  expected.forEach((e, ei) => {
    const ri = reported.findIndex(
      (r, i) => !usedR.has(i) && r.line !== undefined && locationAgrees(r, e) === "yes",
    );
    if (ri >= 0) {
      usedR.add(ri);
      out.push([ei, ri]);
    }
  });
  return out;
};

/** Token counts and calls a {@link MeteredProvider} has seen. */
export interface Meter {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** Calls whose response carried no usage, so the counts above miss them. */
  unmetered: number;
}

/**
 * Wraps a provider to count what it spends. The evaluator records only the sum
 * of input and output tokens, and they are priced differently.
 */
export class MeteredProvider implements LlmProvider {
  readonly meter: Meter = { calls: 0, inputTokens: 0, outputTokens: 0, unmetered: 0 };
  /** The text of the last answer that arrived, so a run can show what could not be read. */
  lastText: string | undefined;

  constructor(private readonly inner: LlmProvider) {}

  async run(
    model: string,
    messages: Message[],
    options?: RunOptions,
  ): Promise<Result<LlmResponse, AppError>> {
    const result = await this.inner.run(model, messages, options);
    this.meter.calls += 1;
    if (result.success) this.lastText = result.data.text;
    const usage = result.success
      ? result.data.usage
      : (result.error as { usage?: LlmResponse["usage"] }).usage;
    if (usage) {
      this.meter.inputTokens += usage.inputTokens;
      this.meter.outputTokens += usage.outputTokens;
    } else {
      this.meter.unmetered += 1;
    }
    return result;
  }

  reset(): void {
    this.meter.calls = 0;
    this.meter.inputTokens = 0;
    this.meter.outputTokens = 0;
    this.meter.unmetered = 0;
  }
}

/** USD per million tokens. */
export interface Price {
  input: number;
  output: number;
}

/**
 * List prices, USD per million tokens: the same built-in table the review
 * budgets charge (src/billing/review-budget.ts, Workers AI list prices), so
 * the suite's dollars per review and the change page's agree (SI-38). A model
 * missing there is reported with no dollar figure rather than a guess.
 *
 * Plus list prices for the Claude and OpenAI candidates (SI-33), which only
 * the suite needs until one is chosen: the budget table's fallback is pinned
 * to its dearest entry, so a model goes there only when the gate runs it (an
 * OpenAI model would then be billed through Unified Billing and must be
 * priced there too). Anthropic's prices, Dec 6 (Haiku 5.5's are for prompts
 * up to 100,000 tokens, which every case is).
 */
export const MODEL_PRICES: Record<string, Price> = {
  ...Object.fromEntries(
    Object.entries(DEFAULT_MODEL_PRICES).map(([model, price]) => [
      model,
      { input: price.inputPerMTok, output: price.outputPerMTok },
    ]),
  ),
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  // OpenAI's GPT-5.6 family through AI Gateway's Unified Billing, at the
  // short-context rates on Cloudflare's model pages (Dec 6); Sol at its
  // standard rate, its 50% promotion having ended Sept 18.
  "openai/gpt-5.6-terra": { input: 2, output: 12 },
  "openai/gpt-5.6-sol": { input: 5, output: 30 },
};

/**
 * The list price of `model`, or undefined when the table has none. An own
 * property only, so an id like `constructor` or `toString` finds no price
 * rather than something inherited from `Object.prototype`.
 */
export function modelPrice(model: string | undefined): Price | undefined {
  return model !== undefined && Object.hasOwn(MODEL_PRICES, model)
    ? MODEL_PRICES[model]
    : undefined;
}

export function dollars(meter: Pick<Meter, "inputTokens" | "outputTokens">, price: Price): number {
  return (meter.inputTokens * price.input + meter.outputTokens * price.output) / 1_000_000;
}

/** How one case went. */
export interface CaseScore {
  name: string;
  shouldPass: boolean;
  /** The gate's verdict; absent when it gave none. */
  passed?: boolean;
  score?: number;
  reason?: string;
  /** The gate returned no verdict at all (a provider error). */
  error?: string;
  expected: number;
  /** Expected findings matched by the judge AND at the stated location. */
  found: number;
  /** Expected findings matched by the judge, wherever the reviewer said they were. */
  foundAnywhere: number;
  reported: number;
  /** Reported findings that match one of the case's known false alarms. */
  falsePositives: number;
  /**
   * Reported findings that match neither list: maybe a real bug nobody listed,
   * maybe a false alarm. Not counted against the reviewer; each goes to a
   * person for triage into the case (see `docs/developer/review-evals.md`).
   */
  unlisted: number;
  /** Which expected findings were matched, by index, for reading results. */
  matched: number[];
  /**
   * Every pair the judge made, `[expected index, reported index]`, placed or
   * not. Indexes past the expected list are the case's false alarms, in order.
   */
  pairs: Array<[number, number]>;
  /**
   * The judge's list, expected findings then false alarms, by {@link entryKey},
   * as it was when the case was scored. Re-scoring maps `pairs` through it, since
   * triage may have added or moved entries since. Absent in results written
   * before Dec 6's judge fix.
   */
  known?: string[];
  /** Which run of the suite this is, from 0, when it was run more than once. */
  round?: number;
  findings: ReportedFinding[];
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}

/**
 * Score one verdict against its case. A finding counts as found when the judge
 * pairs it with a reported finding that is {@link placed}: a reported finding
 * with no location is `foundAnywhere` only, since a reviewer that cannot say
 * where a problem is has not given an author something to fix.
 *
 * The judge sees the case's known false alarms after its expected findings, so
 * a report of one is a false positive. Anything else it reports is unlisted:
 * the expected list is what other reviewers found, not every bug in the
 * change, so an unmatched finding is a question for a person, not a mistake.
 */
export async function scoreCase(
  testCase: ReviewCase,
  result: Result<EvalResult, AppError>,
  judge: Judge,
  usage: { inputTokens: number; outputTokens: number; latencyMs: number },
): Promise<CaseScore> {
  const expected = testCase.expected ?? [];
  const base = {
    name: testCase.name,
    shouldPass: testCase.shouldPass,
    expected: expected.length,
    ...usage,
  };
  if (!result.success) {
    return {
      ...base,
      error: result.error.message,
      found: 0,
      foundAnywhere: 0,
      reported: 0,
      falsePositives: 0,
      unlisted: 0,
      matched: [],
      pairs: [],
      findings: [],
    };
  }
  const findings = reportedFindings(result.data, testCase.diff);
  const pairs = await judge(judgeKnown(testCase), findings);
  return {
    ...base,
    passed: result.data.passed,
    score: result.data.score,
    reason: result.data.reason,
    ...countPairs(expected, findings, pairs),
    pairs,
    known: knownKeys(testCase),
    findings,
  };
}

/**
 * The counts a set of judged pairs gives. Pure, so a stored run can be
 * re-scored under new location rules without asking the judge again
 * ({@link rescoreCase}).
 */
export function countPairs(
  expected: readonly ExpectedFinding[],
  findings: readonly ReportedFinding[],
  pairs: ReadonlyArray<readonly [number, number]>,
): Pick<
  CaseScore,
  "found" | "foundAnywhere" | "reported" | "falsePositives" | "unlisted" | "matched"
> {
  const real = pairs.filter(([ei]) => ei < expected.length);
  const strict = real.filter(([ei, ri]) => {
    const e = expected[ei];
    const r = findings[ri];
    return e !== undefined && r !== undefined && placed(r, e);
  });
  const falsePositives = pairs.length - real.length;
  return {
    found: strict.length,
    foundAnywhere: real.length,
    reported: findings.length,
    falsePositives,
    unlisted: findings.length - pairs.length,
    matched: strict.map(([ei]) => ei).sort((a, b) => a - b),
  };
}

/**
 * Re-score a stored case score under the current rules and the case as it is
 * now, keeping the judge's pairs. Each pair is mapped by the
 * {@link entryKey} of the entry it named (kind, place and summary), so an entry triage added since was never judged and stays
 * unmatched, and a removed one drops its pair. A score stored before Dec 6's
 * judge fix has no such list and is refused rather than mis-scored.
 */
export function rescoreCase(testCase: ReviewCase, score: CaseScore): CaseScore {
  const expected = testCase.expected ?? [];
  const current = {
    expected: expected.length,
    shouldPass: testCase.shouldPass,
    known: knownKeys(testCase),
  };
  if (score.error !== undefined) return { ...score, ...current, unlisted: 0 };
  // Without the list the pairs were judged against, an index cannot be tied to
  // an entry: a case edited since, even keeping its count, would be mis-scored.
  if (score.known === undefined) {
    throw new Error(
      `${score.name}: this result predates re-scoring (no record of what the judge compared), so it cannot be re-scored`,
    );
  }
  const then = score.known;
  const used = new Set<number>();
  const pairs = score.pairs.flatMap(([ki, ri]): Array<[number, number]> => {
    const key = then[ki];
    const now = current.known.findIndex((k, i) => !used.has(i) && k === key);
    if (key === undefined || now < 0) return [];
    used.add(now);
    return [[now, ri]];
  });
  return {
    ...score,
    ...current,
    ...countPairs(expected, score.findings, pairs),
    pairs,
  };
}

/** The numbers the results table reports for one run. */
export interface RunSummary {
  cases: number;
  expected: number;
  /** Found at the right place / expected. */
  recall: number;
  /** Found anywhere / expected. */
  recallAnywhere: number;
  /** Reports matching a known false alarm, per case. */
  falsePositivesPerCase: number;
  /** Reports matching nothing listed, per case: for triage, not a score. */
  unlistedPerCase: number;
  /** Cases whose pass/fail matched `shouldPass`. */
  verdictAccuracy: number;
  /** Cases with no verdict at all. */
  errors: number;
  inputTokensPerCase: number;
  outputTokensPerCase: number;
  /** Absent when the model has no known price. */
  dollarsPerReview?: number;
  /** The median review's dollars, the figure SI-38's target is set in. */
  dollarsPerReviewMedian?: number;
  latencyMsMedian: number;
}

/** The middle value, or the mean of the two middle ones; 0 for none. */
function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length === 0) return 0;
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? 0)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

export function summarize(scores: readonly CaseScore[], price?: Price): RunSummary {
  const n = scores.length || 1;
  const sum = (pick: (s: CaseScore) => number) => scores.reduce((t, s) => t + pick(s), 0);
  const expected = sum((s) => s.expected);
  const median = medianOf(scores.map((s) => s.latencyMs));
  const inputTokens = sum((s) => s.inputTokens);
  const outputTokens = sum((s) => s.outputTokens);
  return {
    cases: scores.length,
    expected,
    recall: expected === 0 ? 0 : sum((s) => s.found) / expected,
    recallAnywhere: expected === 0 ? 0 : sum((s) => s.foundAnywhere) / expected,
    falsePositivesPerCase: sum((s) => s.falsePositives) / n,
    unlistedPerCase: sum((s) => s.unlisted) / n,
    verdictAccuracy: scores.filter((s) => s.passed === s.shouldPass).length / n,
    errors: scores.filter((s) => s.error !== undefined).length,
    inputTokensPerCase: inputTokens / n,
    outputTokensPerCase: outputTokens / n,
    ...(price
      ? {
          dollarsPerReview: dollars({ inputTokens, outputTokens }, price) / n,
          dollarsPerReviewMedian: medianOf(scores.map((s) => dollars(s, price))),
        }
      : {}),
    latencyMsMedian: median,
  };
}

/**
 * Rounds run on identical settings swing widely (Terra placed 3, 7 and 8 of
 * 65 on Dec 6), so the suite runs each setting more than once and reports the
 * mean with the spread. Each round's summary is kept so the spread is visible;
 * the overall summary over every round's cases is the mean of the rounds,
 * since each round has the same cases.
 */
export function summarizeRounds(
  scores: readonly CaseScore[],
  price?: Price,
): { mean: RunSummary; rounds: RunSummary[] } {
  const byRound = new Map<number, CaseScore[]>();
  for (const s of scores) {
    const round = s.round ?? 0;
    byRound.set(round, [...(byRound.get(round) ?? []), s]);
  }
  const rounds = [...byRound.keys()]
    .sort((a, b) => a - b)
    .map((round) => summarize(byRound.get(round) ?? [], price));
  const mean = summarize(scores, price);
  // `cases` and `expected` describe the suite, not the rounds added together.
  const perRound = rounds.length || 1;
  return {
    mean: {
      ...mean,
      cases: mean.cases / perRound,
      errors: mean.errors / perRound,
      expected: mean.expected / perRound,
    },
    rounds,
  };
}

/** The lowest and highest of a figure across rounds. */
export function spread(
  rounds: readonly RunSummary[],
  pick: (r: RunSummary) => number,
): [number, number] {
  const values = rounds.map(pick);
  return values.length === 0 ? [0, 0] : [Math.min(...values), Math.max(...values)];
}

/**
 * Check a case file's shape. Returns the problems, so a bad case fails the
 * unit suite with something readable instead of skewing a run.
 */
export function validateCase(value: unknown): string[] {
  const problems: string[] = [];
  const c = value as Partial<ReviewCase> | null;
  if (c === null || typeof c !== "object") return ["not an object"];
  if (typeof c.name !== "string" || c.name.length === 0) problems.push("name is missing");
  if (typeof c.diff !== "string" || !c.diff.startsWith("diff --git ")) {
    problems.push("diff is not a unified git diff");
  }
  if (typeof c.shouldPass !== "boolean") problems.push("shouldPass is not a boolean");
  const files = typeof c.diff === "string" ? diffFiles(c.diff) : [];
  const severities: Severity[] = ["blocker", "major", "minor", "nit"];
  // A hand-edited case can carry any shape here; report it, never throw.
  const expected: unknown[] =
    c.expected === undefined ? [] : Array.isArray(c.expected) ? c.expected : [];
  if (c.expected !== undefined && !Array.isArray(c.expected)) {
    problems.push("expected is not a list");
  }
  expected.forEach((entry, i) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`expected[${i}] is not an object`);
      return;
    }
    const e = entry as Partial<ExpectedFinding>;
    if (typeof e.file !== "string" || !files.includes(e.file)) {
      problems.push(`expected[${i}].file is not in the diff`);
    }
    const [lo, hi] = Array.isArray(e.lines) ? e.lines : [];
    if (
      !Number.isInteger(lo) ||
      !Number.isInteger(hi) ||
      (lo as number) < 1 ||
      (hi as number) < (lo as number)
    ) {
      problems.push(`expected[${i}].lines is not a range`);
    }
    if (!severities.includes(e.severity as Severity)) {
      problems.push(`expected[${i}].severity is unknown`);
    }
    if (typeof e.summary !== "string" || e.summary.length === 0) {
      problems.push(`expected[${i}].summary is missing`);
    }
  });
  const alarms: unknown[] =
    c.falseAlarms === undefined ? [] : Array.isArray(c.falseAlarms) ? c.falseAlarms : [];
  if (c.falseAlarms !== undefined && !Array.isArray(c.falseAlarms)) {
    problems.push("falseAlarms is not a list");
  }
  alarms.forEach((entry, i) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`falseAlarms[${i}] is not an object`);
      return;
    }
    const a = entry as Partial<KnownFalseAlarm>;
    if (typeof a.summary !== "string" || a.summary.length === 0) {
      problems.push(`falseAlarms[${i}].summary is missing`);
    }
    if (a.file !== undefined && (typeof a.file !== "string" || !files.includes(a.file))) {
      problems.push(`falseAlarms[${i}].file is not in the diff`);
    }
    if (a.lines !== undefined) {
      const [lo, hi] = Array.isArray(a.lines) ? a.lines : [];
      if (
        !Number.isInteger(lo) ||
        !Number.isInteger(hi) ||
        (lo as number) < 1 ||
        (hi as number) < (lo as number)
      ) {
        problems.push(`falseAlarms[${i}].lines is not a range`);
      }
    }
  });
  // Only a blocker or major finding fails a change, so shouldPass follows from the findings.
  // A case with no findings checks the verdict alone (the canary's unsound change).
  const findings = expected.filter(
    (e): e is Partial<ExpectedFinding> => e !== null && typeof e === "object",
  );
  const blocking = findings.some((e) => e.severity === "blocker" || e.severity === "major");
  if (c.shouldPass === true && blocking) {
    problems.push("a case that should pass expects a blocker or major finding");
  }
  if (c.shouldPass === false && findings.length > 0 && !blocking) {
    problems.push("a case that should fail expects no blocker or major finding");
  }
  return problems;
}

/** Run `work` on every item, at most `limit` at a time; results keep the items' order. */
export async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i] as T);
    }
  };
  const n = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  await Promise.all(Array.from({ length: n }, worker));
  return results;
}

/**
 * One case's findings side by side, for reading a run in its log when the
 * results file cannot be fetched: each expected finding with the reported one
 * the judge paired it with and whether the place agreed (FOUND, OTHERFILE,
 * ELSEWHERE in the same file, NO PLACE, or MISSED), each known false alarm
 * reported again (FALSE), then each reported finding on neither list
 * (UNLISTED), for triage.
 */
export function explainCase(testCase: ReviewCase, score: CaseScore): string[] {
  const expected = testCase.expected ?? [];
  const alarms = testCase.falseAlarms ?? [];
  const byExpected = new Map(score.pairs.map(([ei, ri]) => [ei, ri]));
  const paired = new Set(score.pairs.map(([, ri]) => ri));
  const where = (f: { file?: string; line?: number; endLine?: number }) =>
    `${f.file ?? "?"}:${f.line ?? "?"}${f.endLine && f.endLine !== f.line ? `-${f.endLine}` : ""}`;
  const out: string[] = [];
  // A failing verdict with nothing reported is usually the gate failing
  // closed (a timeout, an unreadable answer), which no other line shows.
  if (!score.passed && score.reported === 0 && score.reason) {
    out.push(`  REASON    ${score.reason.replace(/\s+/g, " ").slice(0, 200)}`);
  }
  expected.forEach((e, ei) => {
    const ri = byExpected.get(ei);
    const r = ri === undefined ? undefined : score.findings[ri];
    const agrees = r === undefined ? undefined : locationAgrees(r, e);
    const mark =
      agrees === undefined
        ? "MISSED"
        : agrees === "no"
          ? "ELSEWHERE"
          : agrees === "unknown"
            ? "NO PLACE"
            : agrees === "other-file"
              ? "OTHERFILE"
              : "FOUND";
    out.push(
      `  ${mark.padEnd(9)} [${e.severity}] ${e.file}:${e.lines[0]}-${e.lines[1]} ${e.summary.slice(0, 140)}`,
    );
    if (r) out.push(`            reported ${where(r)} ${r.text.slice(0, 160)}`);
  });
  alarms.forEach((a, ai) => {
    const ri = byExpected.get(expected.length + ai);
    const r = ri === undefined ? undefined : score.findings[ri];
    if (r) out.push(`  FALSE     ${where(r)} ${r.text.slice(0, 160)}`);
    if (r) out.push(`            known false alarm: ${a.summary.slice(0, 140)}`);
  });
  score.findings.forEach((r, ri) => {
    if (!paired.has(ri)) out.push(`  UNLISTED  ${where(r)} ${r.text.slice(0, 160)}`);
  });
  return out;
}

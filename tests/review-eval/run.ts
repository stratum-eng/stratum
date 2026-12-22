/**
 * `npm run eval:review`: run the review eval suite against a model and print
 * recall, false positives per case, tokens, dollars and latency.
 *
 * Not part of `npm test`: it calls a real model and costs money (cents a run on
 * Workers AI). See docs/developer/review-evals.md for how to run it, what the
 * numbers mean, and the recorded results.
 *
 *   npm run eval:review -- [--provider workers-ai|anthropic|openai] [--model M[#EFFORT]]
 *     [--judge-model M | --judge location] [--case NAME]... [--repeat N]
 *     [--budget job|inline] [--max-diff-chars N] [--timeout-ms N] [--max-output-tokens N]
 *     [--reasoning-effort none|low|medium|high] [--concurrency N] [--[no-]explain]
 *     [--context-chars N] [--explore] [--launch-bar [--record]] [--out FILE] [--estimate]
 *   npm run eval:review -- --rescore FILE [--out FILE]
 *   npm run eval:review -- --check [--model M]
 *
 * `--check` (SI-378) calls no model: it asks Cloudflare's free read endpoints
 * whether CLOUDFLARE_API_TOKEN is active, can read Workers AI on
 * CLOUDFLARE_ACCOUNT_ID, and can see the AI Gateway the run uses, and whether
 * the model has a price. It asks only about what the run's reviewer and judge
 * reach (a check it doesn't need prints as skipped), and it reads, so it does
 * not prove inference access. One line per check; exit 1 on any failure (see
 * check.ts). Run it with the run's own flags before `--launch-bar --record`.
 *
 * `--estimate` (SI-319) calls no model and reads no credential: it builds every
 * prompt the run would send, with the same cases, rounds, model, budget and
 * policy, and prints the characters, the tokens (characters / 4) and a low and
 * high dollar figure (see estimate.ts). Run it first and quote its range when
 * asking for a run. With `--launch-bar` it also prints the bar set's median.
 *
 * With the gate's own model and no other flag, the gate's defaults apply, so a
 * baseline measures the gate as projects run it. Any other model is a candidate
 * for the reviewer (SI-33) and gets a reviewer's budget unless a flag says
 * otherwise: the longest timeout a policy allows, the widest diff window, and
 * 16,000 output tokens, since a reasoning model spends its thinking from them.
 * `--model ID#EFFORT` is the same as `--model ID --reasoning-effort EFFORT`, so
 * the workflow's one model input can carry both. Candidates review four cases at
 * a time (`--concurrency`); the baseline reviews one at a time. Most cases
 * finish in a minute or two, but under the reviewer job's budget one slow case
 * may take up to 10 minutes, as it may in production. A
 * candidate's log also lists each case's findings, expected against reported
 * (`--explain`), since the workflow's results file is not always reachable.
 *
 * Every review gets the budget production gives it (SI-223): production runs
 * every AI review as a reviewer job, so `--budget job` (the default) gives each
 * review the job's budget, `ASYNC_REVIEW_TIMEOUT_MS` from `[env.production.vars]`
 * in wrangler.toml (10 minutes; 600,000 ms if it can't be read). `--budget
 * inline` is the old ceiling, 120 seconds a call, for comparing with rows
 * measured before. The summary and the results file name the budget used.
 *
 * Under the summary, two lines say whether the run meets the launch bars
 * (SI-217, thresholds in launch-bar.json): recall placed on the bar set and
 * the median cost per review. `--launch-bar` makes the run exit 1 when either
 * fails or can't be told (no price, no bar cases), for scripted comparisons.
 * Every run then prints its row for the launch-bar history (SI-232),
 * docs/developer/launch-bar-runs.md, ready to paste; `--record` appends it to
 * that file.
 *
 * Every setting runs three times by default (`--repeat`), because one run
 * swings too much to decide anything, and the summary gives the mean of the
 * rounds with each round's figures beside it. The rounds share one queue, so
 * three take about as long as one: unless `--concurrency` says otherwise, it
 * is the per-round figure times the rounds. Findings that match
 * neither an expected finding nor a known false alarm are listed as unlisted,
 * for a person to triage into the case. `--rescore FILE` re-scores a results
 * file under the current rules, keeping its judge's pairs, without calling a
 * model.
 *
 * Repository context (SI-34) is off by default, as in the gate. `--context-chars N`,
 * or `--model ID+context` (24,000) / `ID+context=N`, turns it on: the reviewer then
 * reads the code around each case as the gate would, from git at the case's own
 * commit, fetched from `origin` when the checkout lacks it.
 *
 * Exploration (SI-89) is off by default too. `--explore`, or `--model ID+explore`,
 * lets the reviewer read files, search and list directories at the case's commit
 * itself before its verdict, within the gate's limits (`DEFAULT_EXPLORE_LIMITS`).
 *
 * Credentials come from the environment, never from flags:
 *   workers-ai  CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN (Workers AI Read); a model
 *               that is not `@cf/` (`openai/gpt-5.6-luna`) goes to Cloudflare's
 *               OpenAI-compatible endpoint on the same token, billed to the
 *               account's AI Gateway credits
 *   anthropic   ANTHROPIC_API_KEY  (ANTHROPIC_BASE_URL optional); an `@cf/` judge
 *               model is still asked on Workers AI, with the Cloudflare pair
 *   openai      OPENAI_API_KEY     (OPENAI_BASE_URL optional; any compatible server)
 */
/// <reference types="vite/client" />
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  llmMaxOutputTokens,
  llmTimeoutMs,
  MAX_ASYNC_REVIEW_TIMEOUT_MS,
  MAX_LLM_TIMEOUT_MS,
} from "../../src/evaluation/limits";
import { LLMEvaluator } from "../../src/evaluation/llm-evaluator";
import {
  AnthropicProvider,
  type LlmProvider,
  OpenAiCompatibleProvider,
  WorkersAiProvider,
} from "../../src/evaluation/llm-provider";
import {
  type ReviewFileSource,
  reviewContextChars,
  SUGGESTED_REVIEW_CONTEXT_CHARS,
} from "../../src/evaluation/review-context";
import {
  type CaseScore,
  dollars,
  explainCase,
  type Judge,
  llmJudge,
  locationJudge,
  MeteredProvider,
  mapPool,
  modelPrice,
  type Price,
  type ReviewCase,
  type RunSummary,
  rescoreCase,
  reviewCase,
  scoreCase,
  spread,
  summarizeRounds,
  validateCase,
} from "../../src/evaluation/review-eval";
import { DEFAULT_EXPLORE_LIMITS } from "../../src/evaluation/review-explore";
import {
  type EvalPolicy,
  LLM_REASONING_EFFORTS,
  type LlmReasoningEffort,
} from "../../src/evaluation/types";
import type { AiBinding } from "../../src/types";
import type { Logger } from "../../src/utils/logger";
import {
  type AgentOptions,
  type AgentReviewer,
  CODEX_PRICES,
  codexReviewer,
  EVAL_AI_GATEWAY_ID,
  installCodex,
  installOcr,
  OCR_EFFORTS,
  OCR_PRICES,
  OCR_VERSION,
  ocrReviewer,
  parseAgentOption,
  probeCodexRoute,
  replayReviewer,
} from "./agents";
import { type BudgetMode, budgetMode, describeBudget, reviewBudget } from "./budget";
import { checkLines, checkPlan, runChecks } from "./check";
import {
  AGENTIC_JUDGE_NEEDED,
  agentBarEstimateLines,
  agenticJudgeProblem,
  estimateCommand,
  isAgenticModel,
  resultsFiles,
} from "./estimate";
import { BAR_PRS, barSetTotals, launchBarLines, launchBarVerdict } from "./launch-bar";
import {
  barRecallByRound,
  type LaunchBarRun,
  launchBarRow,
  recordLaunchBarRow,
} from "./launch-bar-record";

/**
 * Every case file, read by Vite at load time (not node:fs: see tests/node-fs.d.ts).
 * Only `cases/`: exported candidates in `candidates/` (SI-320) are never run
 * until a person checks one and moves it here.
 */
const CASE_FILES = import.meta.glob<string>("./cases/*.json", {
  eager: true,
  query: "?raw",
  import: "default",
});

type Args = {
  provider: "workers-ai" | "anthropic" | "openai";
  model?: string;
  judgeModel?: string;
  cases: string[];
  repeat: number;
  maxDiffChars?: number;
  timeoutMs?: number;
  maxOutputTokens?: number;
  reasoningEffort?: LlmReasoningEffort;
  concurrency?: number;
  explain?: boolean;
  contextChars?: number;
  explore?: boolean;
  /** `+verify`, `+floor=SEV`, `+cap=N` for an agentic reviewer (agents.ts). */
  agent?: AgentOptions;
  /** `+cases=bar`: only the bar cases (#495 to #502), for a cheaper agentic run. */
  barOnly?: boolean;
  /** `job` (default): the reviewer job's budget; `inline`: 120 s (SI-223). */
  budget?: BudgetMode;
  /** Exit 1 unless both launch bars pass (SI-217). */
  launchBar?: boolean;
  /** Append the run's row to the launch-bar history (SI-232). */
  record?: boolean;
  /** Print what the run would cost and call no model (SI-319). */
  estimate?: boolean;
  /** Check the token, Workers AI and the gateway, and call no model (SI-378). */
  check?: boolean;
  out?: string;
  rescore?: string;
};

function parseArgs(argv: string[]): Args {
  const args: Args = { provider: "workers-ai", cases: [], repeat: DEFAULT_REPEAT };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${flag} needs a value`);
      return v;
    };
    if (flag === "--") continue;
    if (flag === "--provider") {
      const p = value();
      if (p !== "workers-ai" && p !== "anthropic" && p !== "openai") {
        throw new Error(`unknown provider ${p}`);
      }
      args.provider = p;
    } else if (flag === "--model") {
      // `ID[#EFFORT][+context[=N]][+explore][+repeat=N]`: the workflow's one
      // model input carries the effort, the repository context (SI-34),
      // exploration (SI-89), both off by default, and the rounds too.
      const [spec = "", ...suffixes] = value().split("+");
      const [model, effort] = spec.split("#", 2);
      args.model = model;
      if (effort !== undefined) args.reasoningEffort = reasoningEffort(effort);
      for (const suffix of suffixes) {
        const rounds = /^repeat=(\d+)$/.exec(suffix);
        args.agent ??= {};
        if (suffix === "explore") args.explore = true;
        else if (rounds) args.repeat = Number(rounds[1]);
        else if (suffix === "cases=bar") args.barOnly = true;
        else if (parseAgentOption(suffix, args.agent)) continue;
        else args.contextChars = contextChars(suffix);
      }
    } else if (flag === "--reasoning-effort") args.reasoningEffort = reasoningEffort(value());
    else if (flag === "--max-output-tokens") args.maxOutputTokens = Number(value());
    else if (flag === "--judge-model") args.judgeModel = value();
    else if (flag === "--judge") {
      const j = value();
      if (j !== "location") throw new Error("--judge takes only 'location'");
      args.judgeModel = "location";
    } else if (flag === "--case") args.cases.push(value());
    else if (flag === "--repeat") args.repeat = Number(value());
    else if (flag === "--max-diff-chars") args.maxDiffChars = Number(value());
    else if (flag === "--timeout-ms") args.timeoutMs = Number(value());
    else if (flag === "--budget") args.budget = budgetMode(value());
    else if (flag === "--launch-bar") args.launchBar = true;
    else if (flag === "--record") args.record = true;
    else if (flag === "--estimate") args.estimate = true;
    else if (flag === "--check") args.check = true;
    else if (flag === "--concurrency") args.concurrency = Number(value());
    else if (flag === "--explain") args.explain = true;
    else if (flag === "--no-explain") args.explain = false;
    else if (flag === "--context-chars") args.contextChars = Number(value());
    else if (flag === "--explore") args.explore = true;
    else if (flag === "--out") args.out = value();
    else if (flag === "--rescore") args.rescore = value();
    else throw new Error(`unknown flag ${flag}`);
  }
  return args;
}

/** Rounds per setting: enough to see the spread, and the mean is what a decision uses. */
const DEFAULT_REPEAT = 3;

/** `context` (the suggested ceiling) or `context=N` from a `--model` value. */
function contextChars(value: string): number {
  if (value === "context") return SUGGESTED_REVIEW_CONTEXT_CHARS;
  const match = /^context=(\d+)$/.exec(value);
  if (!match) {
    throw new Error(
      `model suffix must be +context, +context=N, +explore or +repeat=N, not +${value}`,
    );
  }
  return Number(match[1]);
}

function reasoningEffort(value: string): LlmReasoningEffort {
  if (!LLM_REASONING_EFFORTS.includes(value as LlmReasoningEffort)) {
    throw new Error(`reasoning effort must be one of ${LLM_REASONING_EFFORTS.join(", ")}`);
  }
  return value as LlmReasoningEffort;
}

/**
 * A candidate reviewer's budget (SI-33): what a policy may ask for. The
 * 120-second timeout is the inline ceiling; under `--budget job` a policy at
 * that ceiling gets the reviewer job's budget instead, as in production. The
 * gate's 3,000-token default is what the baseline measures; holding a
 * reasoning model to it measures the gate's limits, not the model.
 */
const CANDIDATE_BUDGET = {
  timeoutMs: MAX_LLM_TIMEOUT_MS,
  maxDiffChars: 100_000,
  maxOutputTokens: 16_000,
  concurrency: 4,
};

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

/**
 * The Workers AI binding's `run`, over the REST API, so the suite exercises the
 * gate's own `WorkersAiProvider` (and whatever options it passes) unchanged.
 */
function restAiBinding(accountId: string, token: string): AiBinding {
  return {
    async run(model, options) {
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(options),
        },
      );
      const body = (await response.json()) as {
        success?: boolean;
        result?: unknown;
        errors?: unknown;
      };
      if (!response.ok || body.success === false) {
        throw new Error(
          `Workers AI returned HTTP ${response.status}: ${JSON.stringify(body.errors)}`,
        );
      }
      return body.result as Awaited<ReturnType<AiBinding["run"]>>;
    },
  };
}

/**
 * The providers' own transport timeout. As long as the longest reviewer job
 * budget (15 minutes), so the evaluator's deadline (the gate's, or the job's
 * under `--budget job`) is always the one that applies.
 */
const TIMEOUT_MS = MAX_ASYNC_REVIEW_TIMEOUT_MS;

/**
 * Cloudflare's OpenAI-compatible endpoint for third-party models, billed to
 * the account's AI Gateway credits (Unified Billing) and authenticated by the
 * same Workers AI Read token as `@cf/` models, so an `openai/...` candidate
 * needs no new key or secret. Docs:
 * https://developers.cloudflare.com/ai-gateway/usage/rest-api/
 */
export function cloudflareUnifiedBase(accountId: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1`;
}

/**
 * The model a run reviews with, as {@link makeProvider} picks it, without
 * reading any credential, so `--estimate` can name it.
 */
function modelFor(args: Args): string {
  if (args.model) return args.model;
  if (args.provider === "workers-ai") return LLMEvaluator.DEFAULT_MODEL;
  if (args.provider === "anthropic") return "claude-sonnet-5-5";
  return need("OPENAI_MODEL");
}

/**
 * The budget and policy a run gives its reviewer, from its flags: the gate's
 * defaults for the gate's own model, a candidate's budget otherwise (SI-33),
 * and the reviewer job's time unless `--budget inline` (SI-223). The run and
 * `--estimate` both build the policy here, so the estimate counts the policy
 * text the run sends.
 */
function runSettings(args: Args, model: string) {
  const candidate = model !== LLMEvaluator.DEFAULT_MODEL;
  const budget = reviewBudget(args.budget ?? "job");
  const timeoutMs = args.timeoutMs ?? (candidate ? CANDIDATE_BUDGET.timeoutMs : undefined);
  const maxDiffChars = args.maxDiffChars ?? (candidate ? CANDIDATE_BUDGET.maxDiffChars : undefined);
  const maxOutputTokens =
    args.maxOutputTokens ?? (candidate ? CANDIDATE_BUDGET.maxOutputTokens : undefined);
  const policy: EvalPolicy = {
    evaluators: [
      {
        type: "llm",
        model,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(maxDiffChars !== undefined ? { maxDiffChars } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(args.reasoningEffort !== undefined ? { reasoningEffort: args.reasoningEffort } : {}),
        ...(args.contextChars !== undefined ? { contextChars: args.contextChars } : {}),
        ...(args.explore ? { explore: true } : {}),
        // What `withJobBudget` gives a reviewer job's `llm` entry in production.
        ...(budget.jobBudgetMs !== undefined ? { jobBudgetMs: budget.jobBudgetMs } : {}),
      },
    ],
  };
  const repeat = Math.max(1, Math.floor(args.repeat) || 1);
  return { candidate, budget, timeoutMs, maxDiffChars, maxOutputTokens, policy, repeat };
}

function makeProvider(args: Args): { provider: LlmProvider; model: string } {
  if (args.provider === "workers-ai" && args.model && !args.model.startsWith("@cf/")) {
    // A third-party model (`openai/gpt-5.6-luna`) through Unified Billing.
    return {
      provider: new OpenAiCompatibleProvider(
        cloudflareUnifiedBase(need("CLOUDFLARE_ACCOUNT_ID")),
        need("CLOUDFLARE_API_TOKEN"),
        { timeoutMs: TIMEOUT_MS },
      ),
      model: args.model,
    };
  }
  if (args.provider === "workers-ai") {
    const ai = restAiBinding(need("CLOUDFLARE_ACCOUNT_ID"), need("CLOUDFLARE_API_TOKEN"));
    return {
      provider: new WorkersAiProvider(ai, { timeoutMs: TIMEOUT_MS }),
      model: modelFor(args),
    };
  }
  if (args.provider === "anthropic") {
    return {
      provider: new AnthropicProvider(
        process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com/v1",
        need("ANTHROPIC_API_KEY"),
        { timeoutMs: TIMEOUT_MS },
      ),
      model: modelFor(args),
    };
  }
  return {
    provider: new OpenAiCompatibleProvider(
      process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
      need("OPENAI_API_KEY"),
      { timeoutMs: TIMEOUT_MS },
    ),
    model: modelFor(args),
  };
}

function loadCases(filter: string[]): ReviewCase[] {
  const cases = Object.keys(CASE_FILES)
    .sort()
    .map((path) => {
      const parsed = JSON.parse(CASE_FILES[path] ?? "") as unknown;
      const problems = validateCase(parsed);
      if (problems.length > 0) throw new Error(`${path}: ${problems.join("; ")}`);
      return parsed as ReviewCase;
    });
  const picked = filter.length === 0 ? cases : cases.filter((c) => filter.includes(c.name));
  const unknown = filter.filter((name) => !cases.some((c) => c.name === name));
  if (unknown.length > 0) throw new Error(`no such case: ${unknown.join(", ")}`);
  return picked;
}

/** True when this checkout has `sha` as a commit. */
function hasCommit(sha: string): boolean {
  try {
    execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Make every case's commit readable, fetching the missing ones from `origin`
 * (CI's checkout is shallow). A case whose commit cannot be had would be
 * reviewed without context and skew the comparison, so the run stops instead.
 */
function ensureCommits(cases: readonly ReviewCase[]): void {
  const shas = cases.map((c) => c.source?.sha);
  const unnamed = cases.filter((_, i) => shas[i] === undefined).map((c) => c.name);
  if (unnamed.length > 0) {
    throw new Error(`these cases name no commit to read context at: ${unnamed.join(", ")}`);
  }
  const missing = [...new Set(shas as string[])].filter((sha) => !hasCommit(sha));
  if (missing.length === 0) return;
  execFileSync("git", ["fetch", "--quiet", "--no-tags", "--depth=1", "origin", ...missing], {
    stdio: "inherit",
  });
  const still = missing.filter((sha) => !hasCommit(sha));
  if (still.length > 0) {
    throw new Error(`cannot read these case commits for context: ${still.join(", ")}`);
  }
}

/** The gate's file source, from git at one commit. */
function gitFiles(sha: string): ReviewFileSource {
  return {
    async readFiles(paths) {
      // One `git cat-file --batch` for the lot: a search for callers reads
      // hundreds of files per case, and a process each would dominate the run.
      const out = new Map<string, string | null>(paths.map((path) => [path, null]));
      if (paths.length === 0) return out;
      const bytes = execFileSync("git", ["cat-file", "--batch"], {
        input: `${paths.map((path) => `${sha}:${path}`).join("\n")}\n`,
        maxBuffer: 256 * 1024 * 1024,
      });
      const decoder = new TextDecoder();
      let at = 0;
      for (const path of paths) {
        const eol = bytes.indexOf(10, at);
        if (eol === -1) break;
        const header = decoder.decode(bytes.subarray(at, eol));
        at = eol + 1;
        // "<oid> <type> <size>", or "<spec> missing" for a path that is not there.
        const [, type, size] = header.split(" ");
        if (type === undefined || size === undefined) continue;
        const length = Number(size);
        if (type === "blob") out.set(path, decoder.decode(bytes.subarray(at, at + length)));
        at += length + 1;
      }
      return out;
    },
    async listFiles() {
      return execFileSync("git", ["ls-tree", "-r", "--name-only", sha], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      })
        .split("\n")
        .filter((line) => line !== "");
    },
  };
}

const quiet = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => quiet,
} as unknown as Logger;

const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

/** One round's or the mean's figures in a line, so rounds sit under each other. */
function roundLine(label: string, r: RunSummary): string {
  return (
    `${label.padEnd(8)} placed ${pct(r.recall).padStart(6)}  anywhere ${pct(r.recallAnywhere).padStart(6)}` +
    `  fp ${r.falsePositivesPerCase.toFixed(2)}  unlisted ${r.unlistedPerCase.toFixed(2)}` +
    `  verdicts ${pct(r.verdictAccuracy).padStart(6)}` +
    `${r.dollarsPerReview === undefined ? "" : `  $${r.dollarsPerReview.toFixed(5)}`}`
  );
}

/** Print the summary of a run: the mean of its rounds, each round, and the spread. */
function printSummary(
  scores: readonly CaseScore[],
  price: Price | undefined,
  header: string[],
): RunSummary {
  const { mean: summary, rounds } = summarizeRounds(scores, price);
  console.log("");
  for (const line of header) console.log(line);
  console.log(
    `cases            ${summary.cases} (${summary.expected} expected findings), ${rounds.length} round${rounds.length === 1 ? "" : "s"}`,
  );
  const range = (pick: (r: RunSummary) => number) => {
    const [lo, hi] = spread(rounds, pick);
    return rounds.length > 1 ? ` (rounds ${pct(lo)} to ${pct(hi)})` : "";
  };
  console.log(
    `recall           ${pct(summary.recall)} at the right place${range((r) => r.recall)}, ${pct(summary.recallAnywhere)} anywhere${range((r) => r.recallAnywhere)}`,
  );
  console.log(
    `false positives  ${summary.falsePositivesPerCase.toFixed(2)} per case (known false alarms reported again)`,
  );
  console.log(
    `unlisted         ${summary.unlistedPerCase.toFixed(2)} per case (on neither list: triage into the cases)`,
  );
  console.log(
    `verdicts right   ${pct(summary.verdictAccuracy)}${range((r) => r.verdictAccuracy)} (${summary.errors} with no verdict)`,
  );
  console.log(
    `tokens           ${summary.inputTokensPerCase.toFixed(0)} in + ${summary.outputTokensPerCase.toFixed(0)} out per review`,
  );
  console.log(
    `dollars          ${summary.dollarsPerReview === undefined ? "unknown (no price for this model)" : `$${summary.dollarsPerReview.toFixed(5)} per review (median $${(summary.dollarsPerReviewMedian ?? 0).toFixed(5)})`}`,
  );
  console.log(`latency          ${summary.latencyMsMedian.toFixed(0)} ms median`);
  if (rounds.length > 1) {
    console.log("");
    console.log(roundLine("mean", summary));
    rounds.forEach((r, i) => {
      console.log(roundLine(`round ${i + 1}`, r));
    });
  }
  return summary;
}

/** Each unlisted finding, with its case, for a person to triage. */
function unlistedFindings(scores: readonly CaseScore[]) {
  return scores.flatMap((s) => {
    const paired = new Set(s.pairs.map(([, ri]) => ri));
    return s.findings
      .filter((_, ri) => !paired.has(ri))
      .map((f) => ({ case: s.name, round: s.round ?? 0, ...f }));
  });
}

function writeResults(out: string | URL, body: Record<string, unknown>): void {
  const outDir =
    typeof out === "string" ? out.slice(0, Math.max(0, out.lastIndexOf("/"))) : new URL(".", out);
  if (outDir !== "") mkdirSync(outDir, { recursive: true });
  writeFileSync(out, `${JSON.stringify(body, null, 2)}\n`);
  console.log(`\nresults written to ${typeof out === "string" ? out : out.pathname}`);
}

/**
 * `--rescore FILE`: the stored run's judge pairs under today's location and
 * false-alarm rules, against today's case files. No model is called.
 */
function rescore(file: string, outFile: string | undefined): void {
  const stored = JSON.parse(readFileSync(file, "utf8")) as {
    model?: string;
    cases?: CaseScore[];
  } & Record<string, unknown>;
  const cases = new Map(loadCases([]).map((c) => [c.name, c]));
  const scores = (stored.cases ?? []).map((score) => {
    const testCase = cases.get(score.name);
    if (testCase === undefined) throw new Error(`no such case: ${score.name}`);
    const next = rescoreCase(testCase, score);
    console.log(
      `${score.name.padEnd(22)} found ${next.found}/${next.expected} (was ${score.found})` +
        ` anywhere ${next.foundAnywhere} fp ${next.falsePositives} unlisted ${next.unlisted}`,
    );
    return next;
  });
  const price = modelPrice(stored.model);
  const summary = printSummary(scores, price, [
    `rescored         ${file} (${stored.model ?? "unknown model"}), judge pairs kept`,
  ]);
  writeResults(outFile ?? `${file}.rescored.json`, {
    ...stored,
    rescoredAt: new Date().toISOString(),
    summary,
    rounds: summarizeRounds(scores, price).rounds,
    cases: scores,
    unlisted: unlistedFindings(scores),
  });
}

/** A results file name from the model id: `@cf/meta/x` becomes `meta_x`. */
function resultsName(model: string): string {
  const bare = model.startsWith("@cf/") ? model.slice("@cf/".length) : model;
  return bare.replace(/[^A-Za-z0-9.-]+/g, "_");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.check) {
    const model = modelFor(args);
    const results = await runChecks({
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
      token: process.env.CLOUDFLARE_API_TOKEN,
      gatewayId: EVAL_AI_GATEWAY_ID,
      model,
      // Only what this run's reviewer and judge reach is asked about.
      plan: checkPlan({ provider: args.provider, model, judgeModel: args.judgeModel }),
    });
    for (const line of checkLines(results)) console.log(line);
    if (results.some((r) => !r.ok)) process.exitCode = 1;
    return;
  }
  if (args.estimate && args.record) {
    throw new Error("--estimate makes no run, so there is nothing to --record");
  }
  if (args.estimate && args.rescore !== undefined) {
    console.log("ESTIMATE ONLY: --rescore calls no model, so it costs nothing.");
    return;
  }
  if (args.rescore !== undefined) {
    rescore(args.rescore, args.out);
    return;
  }
  const agentic = isAgenticModel(args.model);
  // Options that only an agentic reviewer reads fail loudly elsewhere, so a run
  // never looks tightened when it was not.
  const agentOptions = Object.keys(args.agent ?? {});
  const ocr = args.model?.startsWith("ocr:") === true;
  if (agentOptions.length > 0 && !args.model?.startsWith("codex:") && !ocr) {
    throw new Error(`+${agentOptions.join(", +")} applies only to a codex: or ocr: model`);
  }
  if (
    ocr &&
    (args.agent?.strict ||
      args.agent?.verify ||
      args.agent?.rubric ||
      args.agent?.notes ||
      args.agent?.outputLimit !== undefined)
  ) {
    throw new Error("+strict, +verify, +rubric, +notes and +outlimit apply only to a codex: model");
  }
  const codexModel = args.model?.startsWith("codex:") ? args.model.slice("codex:".length) : "";
  if (codexModel && args.agent?.spend !== undefined && !CODEX_PRICES[codexModel]) {
    throw new Error(`+spend needs a price for ${codexModel}`);
  }
  if (
    ocr &&
    args.reasoningEffort !== undefined &&
    !(OCR_EFFORTS as readonly string[]).includes(args.reasoningEffort)
  ) {
    throw new Error(`#EFFORT for an ocr: model is ${OCR_EFFORTS.join(", ")}`);
  }
  const ocrModel = ocr ? (args.model ?? "").slice("ocr:".length) : "";
  if (ocr && args.agent?.spend !== undefined && !OCR_PRICES[ocrModel]) {
    throw new Error(`+spend needs a price for ${ocrModel}`);
  }
  if (args.barOnly && !agentic) {
    throw new Error("+cases=bar applies only to a replay: or codex: model; use --case here");
  }
  if (agentic && (args.contextChars !== undefined || args.explore)) {
    throw new Error(
      "+context and +explore apply only to a model call, not a replay: or codex: model",
    );
  }
  if (args.model?.startsWith("replay:") && args.reasoningEffort !== undefined) {
    throw new Error("#EFFORT does not apply to a replay: model");
  }
  // Checked before `--estimate` too, so an estimate never shows a run that
  // would be refused.
  const judgeProblem = agenticJudgeProblem(args);
  if (judgeProblem !== undefined) throw new Error(judgeProblem);
  if (args.estimate) {
    for (const line of agentic ? agentEstimateLines(args) : await estimateLinesFor(args)) {
      console.log(line);
    }
    return;
  }
  if (agentic) {
    await runAgentic(args);
    return;
  }
  const { provider, model } = makeProvider(args);
  // A judge model gets its own provider, chosen by its id the same way, so a
  // Claude or OpenAI candidate is judged by the same `@cf/` model as the
  // Workers AI ones and the recall figures compare.
  const judgeProvider =
    args.judgeModel && args.judgeModel !== "location" && args.judgeModel !== model
      ? makeProvider({
          ...args,
          provider: args.judgeModel.startsWith("@cf/") ? "workers-ai" : args.provider,
          model: args.judgeModel,
        }).provider
      : provider;
  const judge: Judge =
    args.judgeModel === "location"
      ? locationJudge
      : llmJudge(judgeProvider, args.judgeModel ?? model);
  const { candidate, budget, timeoutMs, maxDiffChars, maxOutputTokens, policy, repeat } =
    runSettings(args, model);
  const cases = loadCases(args.cases);
  const withContext = (args.contextChars ?? 0) > 0;
  const readsFiles = withContext || args.explore === true;
  if (readsFiles) ensureCommits(cases);
  const price = modelPrice(model);
  // Per round: a candidate's four, the baseline's one. The rounds run side by
  // side, so three take about as long as one and the workflow's 30 minutes
  // hold whatever `--repeat` is.
  const concurrency = args.concurrency ?? (candidate ? CANDIDATE_BUDGET.concurrency : 1) * repeat;

  // Every round's cases share one queue, so the rounds overlap rather than
  // wait on each other's slowest case.
  const work = Array.from({ length: repeat }, (_, round) =>
    cases.map((testCase) => ({ round, testCase })),
  ).flat();
  const scores = await mapPool(work, concurrency, async ({ round, testCase }) => {
    // Each case gets its own meter, so cases reviewed side by side are counted apart.
    const metered = new MeteredProvider(provider);
    const evaluator = new LLMEvaluator(metered);
    const started = Date.now();
    const result = await reviewCase(
      evaluator,
      testCase,
      policy,
      quiet,
      readsFiles && testCase.source?.sha ? gitFiles(testCase.source.sha) : undefined,
    );
    const latencyMs = Date.now() - started;
    const usage = {
      inputTokens: metered.meter.inputTokens,
      outputTokens: metered.meter.outputTokens,
      latencyMs,
    };
    // One judge call failing (a rate limit, a timeout) must not end the run:
    // that case is judged by location alone, and the line says so.
    let judgedBy = "";
    const scored = await scoreCase(testCase, result, judge, usage).catch(async (error) => {
      judgedBy = ` (judge failed: ${error instanceof Error ? error.message.slice(0, 80) : "error"}; judged by location)`;
      return scoreCase(testCase, result, locationJudge, usage);
    });
    const score: CaseScore = { ...scored, round };
    const verdict = score.error ? `ERROR ${score.error}` : score.passed ? "pass" : "fail";
    // A case's lines print together, so cases finishing side by side do not interleave.
    const lines = [
      `${repeat > 1 ? `r${round + 1} ` : ""}${testCase.name.padEnd(22)} ${verdict.padEnd(5)} found ${score.found}/${score.expected}` +
        ` (anywhere ${score.foundAnywhere}) reported ${score.reported} fp ${score.falsePositives} unlisted ${score.unlisted}` +
        ` ${score.inputTokens}+${score.outputTokens} tok ${metered.meter.calls} call${metered.meter.calls === 1 ? "" : "s"}` +
        `${price ? ` $${dollars(score, price).toFixed(5)}` : ""} ${latencyMs} ms${judgedBy}`,
    ];
    if (args.explain ?? candidate) lines.push(...explainCase(testCase, score));
    // What the reviewer actually said when the gate could not read it: the
    // results file keeps only the reason, and the cause is in the text.
    if (score.reason?.includes("not valid JSON") && metered.lastText !== undefined) {
      // The case's last answer: in a review in parts it may be another part's.
      lines.push(`  LAST ANSWER ${metered.lastText.replace(/\s+/g, " ").slice(0, 400)}`);
    }
    console.log(lines.join("\n"));
    return score;
  });

  const summary = printSummary(scores, price, [
    `model            ${args.provider} ${model}${args.reasoningEffort ? ` (reasoning ${args.reasoningEffort})` : ""}`,
    `review budget    ${describeBudget(budget)}`,
    `budget           ${llmTimeoutMs({ timeoutMs, jobBudgetMs: budget.jobBudgetMs })} ms per call, ${maxDiffChars ?? "gate default"} diff chars, ${maxOutputTokens ?? "gate default"} output tokens, ${concurrency} at a time`,
    `context          ${withContext ? `${args.contextChars} chars per call ceiling, files at each case's commit` : "off (diff alone)"}`,
    `explore          ${args.explore ? "on (the reviewer reads, searches and lists at each case's commit)" : "off"}`,
    `judge            ${args.judgeModel === "location" ? "location only" : (args.judgeModel ?? model)}`,
  ]);

  const barSet = barSetTotals(cases, scores, repeat, loadCases([]));
  const launchBar = launchBarVerdict({
    barFound: barSet.barFound,
    barExpected: barSet.barExpected,
    barMissing: barSet.barMissing,
    medianDollars: summary.dollarsPerReviewMedian,
  });
  console.log(
    `bar set          ${barSet.barFound.toFixed(1)} of ${barSet.barExpected} placed on the #495-#502 cases (${barSet.barAnywhere.toFixed(1)} anywhere)`,
  );
  for (const line of launchBarLines(launchBar)) console.log(line);
  historyRow(args, {
    ranAt: new Date(),
    commit: gitCommit(),
    reviewer: `${args.provider} ${model}${args.reasoningEffort ? ` (reasoning ${args.reasoningEffort})` : ""}`,
    budget: describeBudget(budget),
    repeats: repeat,
    recallByRound: barRecallByRound(barSet.barCases, scores),
    medianDollars: summary.dollarsPerReviewMedian,
    meanDollars: summary.dollarsPerReview,
    verdict: launchBar,
  });

  const out =
    args.out ??
    new URL(
      `results/${new Date().toISOString().slice(0, 10)}-${resultsName(model)}.json`,
      import.meta.url,
    );
  writeResults(out, {
    ranAt: new Date().toISOString(),
    provider: args.provider,
    model,
    judge: args.judgeModel ?? model,
    reasoningEffort: args.reasoningEffort ?? null,
    maxDiffChars: maxDiffChars ?? null,
    timeoutMs: timeoutMs ?? null,
    budget: budget.mode,
    budgetMs: budget.budgetMs,
    jobBudgetMs: budget.jobBudgetMs ?? null,
    maxOutputTokens: maxOutputTokens ?? null,
    contextChars: withContext ? args.contextChars : 0,
    explore: args.explore === true,
    repeat,
    summary,
    bar: {
      cases: [...barSet.barCases],
      expected: barSet.barExpected,
      found: barSet.barFound,
      foundAnywhere: barSet.barAnywhere,
    },
    launchBar,
    rounds: summarizeRounds(scores, price).rounds,
    cases: scores,
    unlisted: unlistedFindings(scores),
  });
  if (args.launchBar && !launchBar.met) process.exitCode = 1;
}

/**
 * `--estimate` for a model call (SI-319): the run's own settings, cases and
 * policy, with every prompt built by the gate's evaluator and none sent. No
 * credential is read and no git fetch is made, so it runs anywhere.
 */
async function estimateLinesFor(args: Args): Promise<string[]> {
  const model = modelFor(args);
  const { budget, timeoutMs, maxDiffChars, maxOutputTokens, policy, repeat } = runSettings(
    args,
    model,
  );
  const withContext = (args.contextChars ?? 0) > 0;
  const judgeModel = args.judgeModel === "location" ? undefined : (args.judgeModel ?? model);
  const effort = args.reasoningEffort ? ` (reasoning ${args.reasoningEffort})` : "";
  const out = args.out !== undefined && existsSync(args.out) ? [args.out] : [];
  return estimateCommand({
    cases: loadCases(args.cases),
    allCases: loadCases([]),
    policy,
    repeat,
    price: modelPrice(model),
    maxOutputTokens: llmMaxOutputTokens({
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    }),
    contextChars: withContext ? reviewContextChars({ contextChars: args.contextChars }) : 0,
    ...(args.explore
      ? { explore: { rounds: DEFAULT_EXPLORE_LIMITS.rounds, chars: DEFAULT_EXPLORE_LIMITS.chars } }
      : {}),
    judgeModel,
    judgePrice: modelPrice(judgeModel),
    model,
    reasoningEffort: args.reasoningEffort,
    reviewer: `${args.provider} ${model}${effort}`,
    resultsFiles: [
      ...out,
      ...resultsFiles(decodeURIComponent(new URL("results/", import.meta.url).pathname)),
    ],
    historyPath: decodeURIComponent(
      new URL("../../docs/developer/launch-bar-runs.md", import.meta.url).pathname,
    ),
    launchBar: args.launchBar === true,
    header: [
      `model            ${args.provider} ${model}${effort}`,
      `review budget    ${describeBudget(budget)}`,
      `budget           ${llmTimeoutMs({ timeoutMs, jobBudgetMs: budget.jobBudgetMs })} ms per call, ${maxDiffChars ?? "gate default"} diff chars, ${maxOutputTokens ?? "gate default"} output tokens`,
      `context          ${withContext ? `${args.contextChars} chars per call ceiling` : "off (diff alone)"}`,
      `explore          ${args.explore ? "on" : "off"}`,
    ],
  });
}

/**
 * `--estimate` for an agentic reviewer: a replay calls no model to review,
 * and an agent reads the repository itself, so what it reads can't be
 * counted from the diffs. Nothing is probed or installed.
 */
function agentEstimateLines(args: Args): string[] {
  const spec = args.model ?? "";
  const cases = loadCases(args.cases).filter(
    (c) => !args.barOnly || BAR_PRS.has(c.source?.pr ?? 0),
  );
  const repeat = Math.max(1, Math.floor(args.repeat) || 1);
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const reviews = `${plural(cases.length, "case")} x ${plural(repeat, "round")} = ${plural(cases.length * repeat, "review")}`;
  const judge =
    args.judgeModel === undefined || args.judgeModel === "location"
      ? "no judge model (--judge location)"
      : `the judge, ${args.judgeModel}, up to one call a review`;
  const what = spec.startsWith("replay:")
    ? "no model reviews: a replay reads its findings from a file"
    : "no figure: an agent reads the repository itself, so its input can't be counted from the diffs";
  return [
    "ESTIMATE ONLY: no model was called and nothing was sent.",
    `model            agent: ${spec}`,
    `reviews          ${reviews}`,
    `estimate         ${what}.`,
    `spend cap        ${args.agent?.spend !== undefined ? `$${args.agent.spend} for the run (+spend)` : "none; +spend=DOLLARS stops starting cases at that run total"}`,
    `not counted      ${judge}`,
    ...(args.launchBar ? agentBarEstimateLines() : []),
  ];
}

/**
 * An agentic reviewer (`replay:PATH`, `codex:MODEL[#EFFORT]`, see agents.ts):
 * the agent reviews each case in a checkout of the whole repository, and its
 * findings are scored with the same judge, location rules and summary as a
 * model call. Its own tokens and dollars are reported as the agent gave them.
 */
/** Median of sorted numbers: the middle one, or the mean of the two middle ones. */
function median(sorted: number[]): number {
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid] ?? 0;
  return sorted.length % 2 ? hi : ((sorted[mid - 1] ?? 0) + hi) / 2;
}

async function runAgentic(args: Args): Promise<void> {
  const spec = args.model ?? "";
  let reviewer: AgentReviewer;
  let label: string;
  let concurrency = args.concurrency ?? 8;
  if (spec.startsWith("replay:")) {
    const replay = replayReviewer(spec.slice("replay:".length));
    reviewer = replay.reviewer;
    label = replay.label;
    concurrency = args.concurrency ?? 4;
  } else if (spec.startsWith("ocr:")) {
    const model = spec.slice("ocr:".length);
    const accountId = need("CLOUDFLARE_ACCOUNT_ID");
    const token = need("CLOUDFLARE_API_TOKEN");
    const route = await probeCodexRoute(accountId, token, model);
    const bin = installOcr();
    const options = args.agent ?? {};
    // Eight minutes a case and four at a time: three waves fit the workflow's 30 minutes.
    reviewer = ocrReviewer(
      bin,
      route,
      model,
      args.reasoningEffort,
      token,
      options.timeoutSeconds !== undefined
        ? options.timeoutSeconds * 1000
        : (args.timeoutMs ?? 480_000),
      options,
    );
    concurrency = args.concurrency ?? 4;
    const settings = [
      options.spend !== undefined ? `spend cap $${options.spend}` : "",
      options.floor ? `floor ${options.floor}` : "",
      options.cap !== undefined ? `cap ${options.cap}` : "",
    ].filter((t) => t !== "");
    label = `opencodereview ${OCR_VERSION} ${model}${args.reasoningEffort ? ` (effort ${args.reasoningEffort})` : ""}${settings.length ? `, ${settings.join(", ")}` : ""}`;
  } else {
    const model = spec.slice("codex:".length);
    const accountId = need("CLOUDFLARE_ACCOUNT_ID");
    const token = need("CLOUDFLARE_API_TOKEN");
    const route = await probeCodexRoute(accountId, token, model);
    installCodex();
    // Ten minutes a case: a full-repository review takes several, and the
    // workflow's 30 minutes hold three waves of eight. With a spend cap, five
    // minutes and four at a time, so a runaway review's cost stays bounded and
    // the guard's worst-case reservations don't starve the queue.
    const options = args.agent ?? {};
    const capped = options.spend !== undefined;
    reviewer = codexReviewer(
      route,
      model,
      args.reasoningEffort,
      token,
      options.timeoutSeconds !== undefined
        ? options.timeoutSeconds * 1000
        : (args.timeoutMs ?? (capped ? 300_000 : 600_000)),
      options,
    );
    if (capped) concurrency = args.concurrency ?? 4;
    const tightening = [
      options.strict ? "strict brief" : "",
      options.rubric ? "severity rubric" : "",
      options.notes ? "repo notes" : "",
      options.outputLimit !== undefined ? `tool output ${options.outputLimit} tokens` : "",
      capped ? `spend cap $${options.spend}` : "",
      options.verify ? "verifier pass" : "",
      options.floor ? `floor ${options.floor}` : "",
      options.cap !== undefined ? `cap ${options.cap}` : "",
    ].filter((t) => t !== "");
    label = `codex ${model}${args.reasoningEffort ? ` (reasoning ${args.reasoningEffort})` : ""}${tightening.length ? `, ${tightening.join(", ")}` : ""}`;
  }
  if (!args.judgeModel) throw new Error(AGENTIC_JUDGE_NEEDED);
  const judge: Judge =
    args.judgeModel === "location"
      ? locationJudge
      : llmJudge(
          makeProvider({
            ...args,
            provider: args.judgeModel.startsWith("@cf/") ? "workers-ai" : args.provider,
            model: args.judgeModel,
          }).provider,
          args.judgeModel,
        );
  const cases = loadCases(args.cases).filter(
    (c) => !args.barOnly || BAR_PRS.has(c.source?.pr ?? 0),
  );
  ensureCommits(cases);
  const repeat = Math.max(1, Math.floor(args.repeat) || 1);
  const work = Array.from({ length: repeat }, (_, round) =>
    cases.map((testCase) => ({ round, testCase })),
  ).flat();
  const dollarsByCase: number[] = [];
  const scores = await mapPool(work, concurrency, async ({ round, testCase }) => {
    const review = await reviewer(testCase);
    if (review.dollars !== undefined) dollarsByCase.push(review.dollars);
    const usage = {
      inputTokens: review.inputTokens,
      outputTokens: review.outputTokens,
      latencyMs: review.latencyMs,
    };
    let judgedBy = "";
    const scored = await scoreCase(testCase, review.result, judge, usage).catch(async (error) => {
      judgedBy = ` (judge failed: ${error instanceof Error ? error.message.slice(0, 80) : "error"}; judged by location)`;
      return scoreCase(testCase, review.result, locationJudge, usage);
    });
    // A judge failure is kept with the case, so a results file says which cases
    // were scored by location alone.
    const score: CaseScore & { judgeFallback?: string } = {
      ...scored,
      round,
      ...(judgedBy ? { judgeFallback: judgedBy.trim() } : {}),
    };
    const verdict = score.error ? `ERROR ${score.error}` : score.passed ? "pass" : "fail";
    console.log(
      [
        `${repeat > 1 ? `r${round + 1} ` : ""}${testCase.name.padEnd(22)} ${verdict.padEnd(5)} found ${score.found}/${score.expected}` +
          ` (anywhere ${score.foundAnywhere}) reported ${score.reported} fp ${score.falsePositives} unlisted ${score.unlisted}` +
          ` ${score.inputTokens}+${score.outputTokens} tok` +
          `${review.dollars !== undefined ? ` $${review.dollars.toFixed(4)}` : ""} ${score.latencyMs} ms${judgedBy}`,
        ...explainCase(testCase, score),
        // Every finding in full, before and after any tightening, so a run's
        // log alone is enough to triage it (the results artifact is not always reachable).
        `FINDINGS ${testCase.name} ${JSON.stringify({ findings: review.findings ?? [], raw: review.rawFindings ?? null, verifyMs: review.verifyMs ?? null, cachedInputTokens: review.cachedInputTokens ?? null, work: review.work ?? null })}`,
      ].join("\n"),
    );
    return score;
  });

  const { barCases, barExpected, barFound, barAnywhere, barMissing } = barSetTotals(
    cases,
    scores,
    repeat,
    loadCases([]),
  );
  const sorted = [...dollarsByCase].sort((a, b) => a - b);
  const meanDollars = sorted.length ? sorted.reduce((t, d) => t + d, 0) / sorted.length : undefined;
  const summary = printSummary(scores, undefined, [
    `model            agent: ${label}`,
    `judge            ${args.judgeModel === "location" ? "location only" : args.judgeModel}`,
  ]);
  console.log(
    `bar set          ${barFound.toFixed(1)} of ${barExpected} placed on the #495-#502 cases (${barAnywhere.toFixed(1)} anywhere)`,
  );
  if (meanDollars !== undefined) {
    console.log(
      `agent dollars    $${meanDollars.toFixed(4)} per review at list price (median $${median(sorted).toFixed(4)})`,
    );
  }
  const launchBar = launchBarVerdict({
    barFound,
    barExpected,
    barMissing,
    medianDollars: sorted.length ? median(sorted) : undefined,
  });
  for (const line of launchBarLines(launchBar)) console.log(line);
  historyRow(args, {
    ranAt: new Date(),
    commit: gitCommit(),
    reviewer: `agent ${label}${args.barOnly ? " (bar cases only)" : ""}`,
    budget: "agent's own",
    repeats: repeat,
    recallByRound: barRecallByRound(barCases, scores),
    medianDollars: sorted.length ? median(sorted) : undefined,
    meanDollars,
    verdict: launchBar,
  });
  writeResults(
    args.out ??
      new URL(
        `results/${new Date().toISOString().slice(0, 10)}-${resultsName(`agent ${label}${args.barOnly ? " bar" : ""}`)}.json`,
        import.meta.url,
      ),
    {
      ranAt: new Date().toISOString(),
      provider: "agent",
      model: label,
      judge: args.judgeModel,
      // Cases the judge failed on, scored by location alone (each case says why).
      judgeFallbacks: scores.filter((s) => "judgeFallback" in s).length,
      repeat,
      summary,
      bar: {
        cases: [...barCases],
        expected: barExpected,
        found: barFound,
        foundAnywhere: barAnywhere,
      },
      agentDollarsPerReview: meanDollars ?? null,
      launchBar,
      rounds: summarizeRounds(scores, undefined).rounds,
      cases: scores,
      unlisted: unlistedFindings(scores),
    },
  );
  if (args.launchBar && !launchBar.met) process.exitCode = 1;
}

/** The commit the eval runs from, short, or undefined outside a git checkout. */
function gitCommit(): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

/**
 * Prints the run's launch-bar history row (SI-232), and with `--record`
 * appends it to docs/developer/launch-bar-runs.md.
 */
function historyRow(args: Args, run: LaunchBarRun): void {
  const row = launchBarRow(run);
  console.log("launch-bar row (docs/developer/launch-bar-runs.md):");
  console.log(row);
  if (args.record) {
    recordLaunchBarRow(
      decodeURIComponent(
        new URL("../../docs/developer/launch-bar-runs.md", import.meta.url).pathname,
      ),
      row,
    );
    console.log("recorded in docs/developer/launch-bar-runs.md");
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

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
 *     [--max-diff-chars N] [--timeout-ms N] [--max-output-tokens N]
 *     [--reasoning-effort none|low|medium|high] [--concurrency N] [--[no-]explain]
 *     [--context-chars N] [--out FILE]
 *
 * With the gate's own model and no other flag, the gate's defaults apply, so a
 * baseline measures the gate as projects run it. Any other model is a candidate
 * for the reviewer (SI-33) and gets a reviewer's budget unless a flag says
 * otherwise: the longest timeout a policy allows, the widest diff window, and
 * 16,000 output tokens, since a reasoning model spends its thinking from them.
 * `--model ID#EFFORT` is the same as `--model ID --reasoning-effort EFFORT`, so
 * the workflow's one model input can carry both. Candidates review four cases at
 * a time (`--concurrency`), so 24 cases at up to two minutes each finish inside
 * the workflow's 30-minute limit; the baseline reviews one at a time. A
 * candidate's log also lists each case's findings, expected against reported
 * (`--explain`), since the workflow's results file is not always reachable.
 *
 * Repository context (SI-34) is off by default, as in the gate. `--context-chars N`,
 * or `--model ID+context` (24,000) / `ID+context=N`, turns it on: the reviewer then
 * reads the code around each case as the gate would, from git at the case's own
 * commit, fetched from `origin` when the checkout lacks it.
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
import { mkdirSync, writeFileSync } from "node:fs";
import { MAX_LLM_TIMEOUT_MS } from "../../src/evaluation/limits";
import { LLMEvaluator } from "../../src/evaluation/llm-evaluator";
import {
  AnthropicProvider,
  type LlmProvider,
  OpenAiCompatibleProvider,
  WorkersAiProvider,
} from "../../src/evaluation/llm-provider";
import {
  type ReviewFileSource,
  SUGGESTED_REVIEW_CONTEXT_CHARS,
} from "../../src/evaluation/review-context";
import {
  type CaseScore,
  type Judge,
  MODEL_PRICES,
  MeteredProvider,
  type ReviewCase,
  dollars,
  explainCase,
  llmJudge,
  locationJudge,
  mapPool,
  reviewCase,
  scoreCase,
  summarize,
  validateCase,
} from "../../src/evaluation/review-eval";
import {
  type EvalPolicy,
  LLM_REASONING_EFFORTS,
  type LlmReasoningEffort,
} from "../../src/evaluation/types";
import type { AiBinding } from "../../src/types";
import type { Logger } from "../../src/utils/logger";

/** Every case file, read by Vite at load time (not node:fs: see tests/node-fs.d.ts). */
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
  out?: string;
};

function parseArgs(argv: string[]): Args {
  const args: Args = { provider: "workers-ai", cases: [], repeat: 1 };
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
      // `ID[#EFFORT][+context[=N]]`: the workflow's one model input carries the
      // effort and the repository context too (SI-34), which is off by default.
      const [spec = "", contextPart] = value().split("+", 2);
      const [model, effort] = spec.split("#", 2);
      args.model = model;
      if (effort !== undefined) args.reasoningEffort = reasoningEffort(effort);
      if (contextPart !== undefined) args.contextChars = contextChars(contextPart);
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
    else if (flag === "--concurrency") args.concurrency = Number(value());
    else if (flag === "--explain") args.explain = true;
    else if (flag === "--no-explain") args.explain = false;
    else if (flag === "--context-chars") args.contextChars = Number(value());
    else if (flag === "--out") args.out = value();
    else throw new Error(`unknown flag ${flag}`);
  }
  return args;
}

/** `context` (the suggested ceiling) or `context=N` from a `--model` value. */
function contextChars(value: string): number {
  if (value === "context") return SUGGESTED_REVIEW_CONTEXT_CHARS;
  const match = /^context=(\d+)$/.exec(value);
  if (!match) throw new Error(`model suffix must be +context or +context=N, not +${value}`);
  return Number(match[1]);
}

function reasoningEffort(value: string): LlmReasoningEffort {
  if (!LLM_REASONING_EFFORTS.includes(value as LlmReasoningEffort)) {
    throw new Error(`reasoning effort must be one of ${LLM_REASONING_EFFORTS.join(", ")}`);
  }
  return value as LlmReasoningEffort;
}

/**
 * A candidate reviewer's budget (SI-33): what an asynchronous review job could
 * give it, within what a policy may ask for. The inline gate's 30-second,
 * 3,000-token call is what the baseline measures; holding a reasoning model to
 * it measures the gate's limits, not the model.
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
 * The providers' own transport timeout. Longer than any deadline the evaluator
 * sets, so the evaluator's (the gate's) deadline is the one that applies.
 */
const TIMEOUT_MS = 300_000;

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
      model: args.model ?? LLMEvaluator.DEFAULT_MODEL,
    };
  }
  if (args.provider === "anthropic") {
    return {
      provider: new AnthropicProvider(
        process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com/v1",
        need("ANTHROPIC_API_KEY"),
        { timeoutMs: TIMEOUT_MS },
      ),
      model: args.model ?? "claude-sonnet-5-5",
    };
  }
  return {
    provider: new OpenAiCompatibleProvider(
      process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
      need("OPENAI_API_KEY"),
      { timeoutMs: TIMEOUT_MS },
    ),
    model: args.model ?? need("OPENAI_MODEL"),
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
      const out = new Map<string, string | null>();
      for (const path of paths) {
        try {
          out.set(
            path,
            execFileSync("git", ["show", `${sha}:${path}`], {
              encoding: "utf8",
              stdio: ["ignore", "pipe", "ignore"],
              maxBuffer: 1024 * 1024,
            }),
          );
        } catch {
          // Not a file at that commit: the gate's source says null too.
          out.set(path, null);
        }
      }
      return out;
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

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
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
  const candidate = model !== LLMEvaluator.DEFAULT_MODEL;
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
      },
    ],
  };
  const cases = loadCases(args.cases);
  const withContext = (args.contextChars ?? 0) > 0;
  if (withContext) ensureCommits(cases);
  const scores: CaseScore[] = [];
  const price = MODEL_PRICES[model];
  const concurrency = args.concurrency ?? (candidate ? CANDIDATE_BUDGET.concurrency : 1);

  for (let round = 0; round < args.repeat; round++) {
    // Each case gets its own meter, so cases reviewed side by side are counted apart.
    const roundScores = await mapPool(cases, concurrency, async (testCase) => {
      const metered = new MeteredProvider(provider);
      const evaluator = new LLMEvaluator(metered);
      const started = Date.now();
      const result = await reviewCase(
        evaluator,
        testCase,
        policy,
        quiet,
        withContext && testCase.source?.sha ? gitFiles(testCase.source.sha) : undefined,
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
      const score = await scoreCase(testCase, result, judge, usage).catch(async (error) => {
        judgedBy = ` (judge failed: ${error instanceof Error ? error.message.slice(0, 80) : "error"}; judged by location)`;
        return scoreCase(testCase, result, locationJudge, usage);
      });
      const verdict = score.error ? `ERROR ${score.error}` : score.passed ? "pass" : "fail";
      console.log(
        `${testCase.name.padEnd(22)} ${verdict.padEnd(5)} found ${score.found}/${score.expected}` +
          ` (anywhere ${score.foundAnywhere}) reported ${score.reported} fp ${score.falsePositives}` +
          ` ${score.inputTokens}+${score.outputTokens} tok` +
          `${price ? ` $${dollars(score, price).toFixed(5)}` : ""} ${latencyMs} ms${judgedBy}`,
      );
      if (args.explain ?? candidate) console.log(explainCase(testCase, score).join("\n"));
      return score;
    });
    scores.push(...roundScores);
  }

  const summary = summarize(scores, price);
  console.log("");
  console.log(
    `model            ${args.provider} ${model}${args.reasoningEffort ? ` (reasoning ${args.reasoningEffort})` : ""}`,
  );
  console.log(
    `budget           ${timeoutMs ?? "gate default"} ms, ${maxDiffChars ?? "gate default"} diff chars, ${maxOutputTokens ?? "gate default"} output tokens, ${concurrency} at a time`,
  );
  console.log(
    `context          ${withContext ? `${args.contextChars} chars per call ceiling, files at each case's commit` : "off (diff alone)"}`,
  );
  console.log(
    `judge            ${args.judgeModel === "location" ? "location only" : (args.judgeModel ?? model)}`,
  );
  console.log(`cases            ${summary.cases} (${summary.expected} expected findings)`);
  console.log(
    `recall           ${pct(summary.recall)} at the right place, ${pct(summary.recallAnywhere)} anywhere`,
  );
  console.log(`false positives  ${summary.falsePositivesPerCase.toFixed(2)} per case`);
  console.log(
    `verdicts right   ${pct(summary.verdictAccuracy)} (${summary.errors} with no verdict)`,
  );
  console.log(
    `tokens           ${summary.inputTokensPerCase.toFixed(0)} in + ${summary.outputTokensPerCase.toFixed(0)} out per review`,
  );
  console.log(
    `dollars          ${summary.dollarsPerReview === undefined ? "unknown (no price for this model)" : `$${summary.dollarsPerReview.toFixed(5)} per review (median $${(summary.dollarsPerReviewMedian ?? 0).toFixed(5)})`}`,
  );
  console.log(`latency          ${summary.latencyMsMedian.toFixed(0)} ms median`);

  const out =
    args.out ??
    new URL(
      `results/${new Date().toISOString().slice(0, 10)}-${model.replace(/^@cf\//, "").replace(/[^A-Za-z0-9.-]+/g, "_")}.json`,
      import.meta.url,
    );
  const outDir =
    typeof out === "string" ? out.slice(0, Math.max(0, out.lastIndexOf("/"))) : new URL(".", out);
  if (outDir !== "") mkdirSync(outDir, { recursive: true });
  writeFileSync(
    out,
    `${JSON.stringify(
      {
        ranAt: new Date().toISOString(),
        provider: args.provider,
        model,
        judge: args.judgeModel ?? model,
        reasoningEffort: args.reasoningEffort ?? null,
        maxDiffChars: maxDiffChars ?? null,
        timeoutMs: timeoutMs ?? null,
        maxOutputTokens: maxOutputTokens ?? null,
        contextChars: withContext ? args.contextChars : 0,
        repeat: args.repeat,
        summary,
        cases: scores,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`\nresults written to ${typeof out === "string" ? out : out.pathname}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

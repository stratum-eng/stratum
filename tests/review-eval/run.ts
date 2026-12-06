/**
 * `npm run eval:review`: run the review eval suite against a model and print
 * recall, false positives per case, tokens, dollars and latency.
 *
 * Not part of `npm test`: it calls a real model and costs money (cents a run on
 * Workers AI). See docs/developer/review-evals.md for how to run it, what the
 * numbers mean, and the recorded results.
 *
 *   npm run eval:review -- [--provider workers-ai|anthropic|openai] [--model M]
 *     [--judge-model M | --judge location] [--case NAME]... [--repeat N]
 *     [--max-diff-chars N] [--timeout-ms N] [--out FILE]
 *
 * Without --max-diff-chars or --timeout-ms the gate's own defaults apply, so a
 * baseline measures the gate as projects run it.
 *
 * Credentials come from the environment, never from flags:
 *   workers-ai  CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN (Workers AI Read)
 *   anthropic   ANTHROPIC_API_KEY  (ANTHROPIC_BASE_URL optional)
 *   openai      OPENAI_API_KEY     (OPENAI_BASE_URL optional; any compatible server)
 */
/// <reference types="vite/client" />
import { mkdirSync, writeFileSync } from "node:fs";
import { LLMEvaluator } from "../../src/evaluation/llm-evaluator";
import {
  AnthropicProvider,
  type LlmProvider,
  OpenAiCompatibleProvider,
  WorkersAiProvider,
} from "../../src/evaluation/llm-provider";
import {
  type CaseScore,
  type Judge,
  MODEL_PRICES,
  MeteredProvider,
  type ReviewCase,
  dollars,
  llmJudge,
  locationJudge,
  reviewCase,
  scoreCase,
  summarize,
  validateCase,
} from "../../src/evaluation/review-eval";
import type { EvalPolicy } from "../../src/evaluation/types";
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
    } else if (flag === "--model") args.model = value();
    else if (flag === "--judge-model") args.judgeModel = value();
    else if (flag === "--judge") {
      const j = value();
      if (j !== "location") throw new Error("--judge takes only 'location'");
      args.judgeModel = "location";
    } else if (flag === "--case") args.cases.push(value());
    else if (flag === "--repeat") args.repeat = Number(value());
    else if (flag === "--max-diff-chars") args.maxDiffChars = Number(value());
    else if (flag === "--timeout-ms") args.timeoutMs = Number(value());
    else if (flag === "--out") args.out = value();
    else throw new Error(`unknown flag ${flag}`);
  }
  return args;
}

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

function makeProvider(args: Args): { provider: LlmProvider; model: string } {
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
  const metered = new MeteredProvider(provider);
  const evaluator = new LLMEvaluator(metered);
  const judge: Judge =
    args.judgeModel === "location" ? locationJudge : llmJudge(provider, args.judgeModel ?? model);
  const policy: EvalPolicy = {
    evaluators: [
      {
        type: "llm",
        model,
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        ...(args.maxDiffChars !== undefined ? { maxDiffChars: args.maxDiffChars } : {}),
      },
    ],
  };
  const cases = loadCases(args.cases);
  const scores: CaseScore[] = [];
  const price = MODEL_PRICES[model];

  for (let round = 0; round < args.repeat; round++) {
    for (const testCase of cases) {
      metered.reset();
      const started = Date.now();
      const result = await reviewCase(evaluator, testCase, policy, quiet);
      const latencyMs = Date.now() - started;
      const score = await scoreCase(testCase, result, judge, {
        inputTokens: metered.meter.inputTokens,
        outputTokens: metered.meter.outputTokens,
        latencyMs,
      });
      scores.push(score);
      const verdict = score.error ? `ERROR ${score.error}` : score.passed ? "pass" : "fail";
      console.log(
        `${testCase.name.padEnd(22)} ${verdict.padEnd(5)} found ${score.found}/${score.expected}` +
          ` (anywhere ${score.foundAnywhere}) reported ${score.reported} fp ${score.falsePositives}` +
          ` ${score.inputTokens}+${score.outputTokens} tok` +
          `${price ? ` $${dollars(score, price).toFixed(5)}` : ""} ${latencyMs} ms`,
      );
    }
  }

  const summary = summarize(scores, price);
  console.log("");
  console.log(`model            ${args.provider} ${model}`);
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
        maxDiffChars: args.maxDiffChars ?? null,
        timeoutMs: args.timeoutMs ?? null,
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

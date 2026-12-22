/**
 * What a review eval run gives its reviewer: the `--model` value's suffixes,
 * the budget and policy built from the flags, and, with `+policy` or
 * `--policy FILE`, the repository's own production policy.
 *
 * Kept apart from run.ts, which runs on import, so the rules here are tested.
 *
 * Without a policy, the reviewer gets a bare `llm` entry: the gate's defaults
 * for the gate's own model, a candidate's budget for any other (SI-33). That
 * is not what a production review of this repository sends. Production loads
 * `.stratum/policy.yaml` off the base branch, so its review runs with that
 * file's `llm` settings (effort, diff window, output budget, timeout,
 * threshold), sends the whole sanitized policy as policy context, adds the
 * base branch's `.stratum/review.md` as review guidance, and answers the
 * policy's `review.checks`. `+policy` loads the file with the parser
 * production uses (`parsePolicyContent`, `withReviewFile`) and hands the gate's
 * evaluator that policy, so the prompt, the guidance and the checks are built
 * by the same code a production review runs. Only the model comes from the
 * command line, and an explicit `#EFFORT` or flag still wins over the file.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { CI_CONFIG_PATH } from "../../src/evaluation/ci-config";
import { llmMaxOutputTokens, MAX_LLM_TIMEOUT_MS } from "../../src/evaluation/limits";
import { LLMEvaluator } from "../../src/evaluation/llm-evaluator";
import { parsePolicyContent } from "../../src/evaluation/policy-loader";
import { SUGGESTED_REVIEW_CONTEXT_CHARS } from "../../src/evaluation/review-context";
import type { ReviewCase } from "../../src/evaluation/review-eval";
import { withReviewFile } from "../../src/evaluation/review-guidance";
import {
  type EvalPolicy,
  LLM_REASONING_EFFORTS,
  type LlmEvaluatorConfig,
  type LlmReasoningEffort,
} from "../../src/evaluation/types";
import { type AgentOptions, parseAgentOption } from "./agents";
import { type BudgetMode, type ReviewBudget, reviewBudget } from "./budget";

/** The checkout running the eval: its root, where `.stratum/` is. */
export const REPO_ROOT = decodeURIComponent(new URL("../../", import.meta.url).pathname);

/** What `+policy` loads: this repository's production policy. */
export const PRODUCTION_POLICY_PATH = join(REPO_ROOT, ".stratum", "policy.yaml");

/** Rounds per setting: enough to see the spread, and the mean is what a decision uses. */
export const DEFAULT_REPEAT = 3;

/**
 * A candidate reviewer's budget (SI-33): what a policy may ask for. The
 * 120-second timeout is the inline ceiling; under `--budget job` a policy at
 * that ceiling gets the reviewer job's budget instead, as in production. The
 * gate's 3,000-token default is what the baseline measures; holding a
 * reasoning model to it measures the gate's limits, not the model.
 */
export const CANDIDATE_BUDGET = {
  timeoutMs: MAX_LLM_TIMEOUT_MS,
  maxDiffChars: 100_000,
  maxOutputTokens: 16_000,
  concurrency: 4,
};

/** The flags that shape what the reviewer gets, as run.ts parses them. */
export type ReviewerArgs = {
  model?: string;
  repeat: number;
  maxDiffChars?: number;
  timeoutMs?: number;
  maxOutputTokens?: number;
  reasoningEffort?: LlmReasoningEffort;
  contextChars?: number;
  explore?: boolean;
  /** `+verify`, `+floor=SEV`, `+cap=N` for an agentic reviewer (agents.ts). */
  agent?: AgentOptions;
  /** `+cases=bar`: only the bar cases (#495 to #502), for a cheaper agentic run. */
  barOnly?: boolean;
  /** `job` (default): the reviewer job's budget; `inline`: 120 s (SI-223). */
  budget?: BudgetMode;
  /** `--policy FILE` or `+policy`: review under that policy file's settings. */
  policyFile?: string;
};

/** The suffixes a `--model` value takes, for the error message and the docs. */
export const MODEL_SUFFIXES = "+context, +context=N, +explore, +policy or +repeat=N";

/**
 * Apply a `--model` value, `ID[#EFFORT][+context[=N]][+explore][+policy][+repeat=N]`,
 * to `into`: the workflow's one model input carries the effort, the
 * repository context (SI-34), exploration (SI-89), the production policy and
 * the rounds. `+policy` keeps a `--policy FILE` given before it.
 */
export function applyModelValue(value: string, into: ReviewerArgs): void {
  const [spec = "", ...suffixes] = value.split("+");
  const [model, effort] = spec.split("#", 2);
  into.model = model;
  if (effort !== undefined) into.reasoningEffort = reasoningEffort(effort);
  for (const suffix of suffixes) {
    const rounds = /^repeat=(\d+)$/.exec(suffix);
    into.agent ??= {};
    if (suffix === "explore") into.explore = true;
    else if (suffix === "policy") into.policyFile ??= PRODUCTION_POLICY_PATH;
    else if (rounds) into.repeat = Number(rounds[1]);
    else if (suffix === "cases=bar") into.barOnly = true;
    else if (parseAgentOption(suffix, into.agent)) continue;
    else into.contextChars = contextChars(suffix);
  }
}

/** `context` (the suggested ceiling) or `context=N` from a `--model` value. */
export function contextChars(value: string): number {
  if (value === "context") return SUGGESTED_REVIEW_CONTEXT_CHARS;
  const match = /^context=(\d+)$/.exec(value);
  if (!match) throw new Error(`model suffix must be ${MODEL_SUFFIXES}, not +${value}`);
  return Number(match[1]);
}

export function reasoningEffort(value: string): LlmReasoningEffort {
  if (!LLM_REASONING_EFFORTS.includes(value as LlmReasoningEffort)) {
    throw new Error(`reasoning effort must be one of ${LLM_REASONING_EFFORTS.join(", ")}`);
  }
  return value as LlmReasoningEffort;
}

/** A policy file loaded as production loads it, with its `llm` entry. */
export type RunPolicy = {
  /** Where it was read from. */
  path: string;
  /** The path from the repository root, for headers and the history row. */
  label: string;
  policy: EvalPolicy;
  /** The entry the gate reviews with: the first `llm` one, as the evaluator picks it. */
  llm: LlmEvaluatorConfig;
  /** The guidance file it carries (`review.md` beside the policy file), if any. */
  guidanceFile?: string;
};

/**
 * Load a policy file for a run the way `loadPolicy` (policy-loader.ts) builds a
 * repository's policy from a file it found on the base branch: parsed by
 * `parsePolicyContent` with no LLM providers and no CI steps, marked as the
 * repository's, and, since it runs the `llm` evaluator, with the `review.md`
 * beside it attached by `withReviewFile`. A YAML file unless it ends in
 * `.json`.
 *
 * Fails, rather than measure something production would not run, when the
 * file is malformed, fails closed, has no `llm` entry, or has a `ci.yaml`
 * beside it (production would put its steps in the policy context, and the
 * eval does not read them).
 */
export function loadRunPolicy(path: string, root: string = REPO_ROOT): RunPolicy {
  const full = isAbsolute(path) ? path : resolve(path);
  const rel = relative(root, full);
  const label = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel : full;
  let content: string;
  try {
    content = readFileSync(full, "utf8");
  } catch (error) {
    throw new Error(
      `cannot read the policy ${label}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const dir = dirname(full);
  const ci = join(dir, basename(CI_CONFIG_PATH));
  if (existsSync(ci)) {
    throw new Error(
      `${label} has a ci.yaml beside it; production adds its steps to the policy context and the eval does not read them`,
    );
  }
  const format = full.endsWith(".json") ? "json" : "yaml";
  // No CI file, so no step names, as `loadPolicy` passes when ci.yaml is missing.
  const parsed = parsePolicyContent(content, format, undefined, undefined, new Set());
  if (parsed.status !== "ok") throw new Error(`${label} is malformed: ${parsed.reason}`);
  if (parsed.policy.configError !== undefined) {
    throw new Error(`${label} fails closed: ${parsed.policy.configError}`);
  }
  let policy: EvalPolicy = { ...parsed.policy, source: "repository" };
  if (!policy.evaluators.some((entry) => entry.type === "llm")) {
    throw new Error(`${label} has no llm evaluator to review with`);
  }
  const guidancePath = join(dir, "review.md");
  let guidanceFile: string | undefined;
  if (existsSync(guidancePath)) {
    const review = withReviewFile(policy.review, readFileSync(guidancePath, "utf8"));
    if (review) policy = { ...policy, review };
    if (review?.file !== undefined) {
      const guidanceRel = relative(root, guidancePath);
      guidanceFile =
        guidanceRel !== "" && !guidanceRel.startsWith("..") ? guidanceRel : guidancePath;
    }
  }
  const llm = policy.evaluators.find((e): e is LlmEvaluatorConfig => e.type === "llm");
  if (llm === undefined) throw new Error(`${label} has no llm evaluator to review with`);
  return { path: full, label, policy, llm, ...(guidanceFile ? { guidanceFile } : {}) };
}

/** Everything a run's reviewer is given, as {@link runSettings} resolves it. */
export type RunSettings = {
  /** Any model but the gate's own: a candidate's budget and concurrency (SI-33). */
  candidate: boolean;
  budget: ReviewBudget;
  timeoutMs?: number;
  maxDiffChars?: number;
  maxOutputTokens?: number;
  /** The effort sent: `#EFFORT` or the flag, else the policy's. */
  reasoningEffort?: LlmReasoningEffort;
  contextChars?: number;
  explore: boolean;
  /** The output cap each call gets, as the gate resolves it: what `--estimate` counts. */
  outputCap: number;
  /** What the evaluator is handed. */
  policy: EvalPolicy;
  /** The policy file in use, if any. */
  runPolicy?: RunPolicy;
  repeat: number;
};

/**
 * The budget and policy a run gives its reviewer, from its flags: the gate's
 * defaults for the gate's own model, a candidate's budget otherwise (SI-33),
 * and the reviewer job's time unless `--budget inline` (SI-223). The run and
 * `--estimate` both build the policy here, so the estimate counts the policy
 * text the run sends.
 *
 * With a policy file, its `llm` entry replaces the defaults: every field it
 * sets is kept, the model is the run's, and a flag or `#EFFORT` given on the
 * command line wins over the file. The rest of the policy goes to the
 * evaluator as it is, for the policy context, guidance and checks.
 */
export function runSettings(
  args: ReviewerArgs,
  model: string,
  options: { runPolicy?: RunPolicy; budget?: ReviewBudget } = {},
): RunSettings {
  const { runPolicy } = options;
  const candidate = model !== LLMEvaluator.DEFAULT_MODEL;
  const budget = options.budget ?? reviewBudget(args.budget ?? "job");
  const repeat = Math.max(1, Math.floor(args.repeat) || 1);
  const jobBudget = budget.jobBudgetMs !== undefined ? { jobBudgetMs: budget.jobBudgetMs } : {};
  if (runPolicy !== undefined) {
    const entry = runPolicy.llm;
    const timeoutMs = args.timeoutMs ?? entry.timeoutMs;
    const maxDiffChars = args.maxDiffChars ?? entry.maxDiffChars;
    const maxOutputTokens = args.maxOutputTokens ?? entry.maxOutputTokens;
    const effort = args.reasoningEffort ?? entry.reasoningEffort;
    const context = args.contextChars ?? entry.contextChars;
    const explore = args.explore === true || entry.explore === true;
    const llm: LlmEvaluatorConfig = {
      ...entry,
      model,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(maxDiffChars !== undefined ? { maxDiffChars } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
      ...(context !== undefined ? { contextChars: context } : {}),
      ...(explore ? { explore: true } : {}),
      // What `withJobBudget` (review-job.ts) gives a reviewer job's `llm` entry.
      ...jobBudget,
    };
    const policy: EvalPolicy = {
      ...runPolicy.policy,
      evaluators: runPolicy.policy.evaluators.map((e) => (e === entry ? llm : e)),
    };
    return {
      candidate,
      budget,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(maxDiffChars !== undefined ? { maxDiffChars } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
      ...(context !== undefined ? { contextChars: context } : {}),
      explore,
      outputCap: llmMaxOutputTokens(llm),
      policy,
      runPolicy,
      repeat,
    };
  }
  const timeoutMs = args.timeoutMs ?? (candidate ? CANDIDATE_BUDGET.timeoutMs : undefined);
  const maxDiffChars = args.maxDiffChars ?? (candidate ? CANDIDATE_BUDGET.maxDiffChars : undefined);
  const maxOutputTokens =
    args.maxOutputTokens ?? (candidate ? CANDIDATE_BUDGET.maxOutputTokens : undefined);
  const llm: LlmEvaluatorConfig = {
    type: "llm",
    model,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxDiffChars !== undefined ? { maxDiffChars } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(args.reasoningEffort !== undefined ? { reasoningEffort: args.reasoningEffort } : {}),
    ...(args.contextChars !== undefined ? { contextChars: args.contextChars } : {}),
    ...(args.explore ? { explore: true } : {}),
    // What `withJobBudget` gives a reviewer job's `llm` entry in production.
    ...jobBudget,
  };
  return {
    candidate,
    budget,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxDiffChars !== undefined ? { maxDiffChars } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(args.reasoningEffort !== undefined ? { reasoningEffort: args.reasoningEffort } : {}),
    ...(args.contextChars !== undefined ? { contextChars: args.contextChars } : {}),
    explore: args.explore === true,
    outputCap: llmMaxOutputTokens(llm),
    policy: { evaluators: [llm] },
    repeat,
  };
}

/**
 * The reviewer as the header and the launch-bar history name it, so runs
 * under a policy file never read as runs under the bare defaults:
 * `workers-ai openai/gpt-5.6-luna (reasoning high, policy .stratum/policy.yaml)`.
 */
export function reviewerLabel(provider: string, model: string, settings: RunSettings): string {
  const notes = [
    settings.reasoningEffort ? `reasoning ${settings.reasoningEffort}` : "",
    settings.runPolicy ? `policy ${settings.runPolicy.label}` : "",
  ].filter((note) => note !== "");
  return `${provider} ${model}${notes.length > 0 ? ` (${notes.join(", ")})` : ""}`;
}

/** The header's `policy` line: what the reviewer is given beside the diff. */
export function policyLine(settings: RunSettings): string {
  const run = settings.runPolicy;
  if (run === undefined) {
    return "policy           none: a bare llm entry, no review guidance or checks (+policy for production's)";
  }
  const llm = run.llm;
  const verdict = [
    llm.threshold !== undefined ? `threshold ${llm.threshold}` : "",
    llm.advisory ? "advisory" : "",
  ].filter((t) => t !== "");
  const checks = (run.policy.review?.checks ?? []).map((c) => c.name);
  const parts = [
    `llm settings${verdict.length > 0 ? ` (${verdict.join(", ")})` : ""}`,
    "the whole policy as policy context",
    run.guidanceFile ? `review guidance from ${run.guidanceFile}` : "no review guidance",
    checks.length > 0
      ? `${checks.length} review check${checks.length === 1 ? "" : "s"} (${checks.join(", ")})`
      : "no review checks",
  ];
  return `policy           ${run.label} as production reads it: ${parts.join(", ")}`;
}

/**
 * The launch-bar history's budget cell: the review budget, and with a policy
 * file the settings it gave the `llm` entry.
 */
export function budgetLabel(described: string, settings: RunSettings): string {
  if (settings.runPolicy === undefined) return described;
  const set = (value: number | undefined, what: string) =>
    value !== undefined ? `${value} ${what}` : `default ${what}`;
  return `${described}; ${settings.runPolicy.label}: ${set(settings.maxDiffChars, "diff chars")}, ${set(settings.maxOutputTokens, "output tokens")}, ${set(settings.timeoutMs, "ms timeout")}`;
}

/**
 * The block GitHub pull request bodies open with when Stratum promotes a
 * change (src/routes/changes.ts): `## Stratum review`, the change, the
 * workspace and the evaluation's verdict. The cases were taken from those pull
 * requests, but production's gate reviews the change's own description, which
 * never has it, and "Evaluation: passed, score 1" tells the reviewer the change
 * already passed.
 */
const PROMOTION_HEADER =
  /^## Stratum review\r?\n\r?\n- Change: `[^`\r\n]*`\r?\n- Workspace: `[^`\r\n]*`\r?\n- Evaluation: (?:passed|failed), score [^\r\n]*(?:(?:\r?\n)+|$)/;

/** A description without the promotion header, if it opens with one. */
export function withoutPromotionHeader(description: string): string {
  return description.replace(PROMOTION_HEADER, "");
}

/** The case as the reviewer is shown it: its description without the promotion header. */
export function reviewedCase(testCase: ReviewCase): ReviewCase {
  if (testCase.description === undefined) return testCase;
  const description = withoutPromotionHeader(testCase.description);
  if (description === testCase.description) return testCase;
  const { description: _old, ...rest } = testCase;
  return description.trim() === "" ? rest : { ...rest, description };
}

/**
 * Whether a Workers AI run's model goes to Cloudflare's OpenAI-compatible
 * endpoint (Unified Billing) rather than `/ai/run/`: any model that isn't a
 * Workers AI `@cf/` one, the gate's default `openai/gpt-5.6-luna` included.
 */
export function takesUnifiedEndpoint(model: string): boolean {
  return !model.startsWith("@cf/");
}
